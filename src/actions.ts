// AI 动作注册表：对话中模型通过 sb-action 块请求执行的写/查询操作。
// 与 scripts/sb.py 的幂等操作（capture/complete/checkin/enrich）语义同源，纪律一致：
// 行级手术、幂等、当日同名/已完成/已打卡均为 no-op 并明示，永不静默失败；
// 分诊 enrich_card：受控词表由执行器强制（area/project 只能引用现有卡片）、
// 只补空字段非空不覆盖（force 显式覆盖）、写后校验失败不落盘；
// 属性值更新（status/time/due）同门：枚举/格式先行拒绝，任务 done↔completedAt 联动。
import {
  ENUMS,
  SUBTYPE_ENUMS,
  TYPE_ROOTS,
  SESSION_RE,
  SESSION_STAMP_RE,
  cleanTag,
  sessionMinutes,
  stampMs,
  validStamp,
  localNow,
  newMeetingContent,
  newTaskContent,
  parseFm,
  setCheckins,
  setCheckinNotes,
  setField,
  setStringList,
  setTags,
  splitFm,
  taskFileName,
  meetingFileName,
  validateCard,
  validDate,
  validDue,
  validIcon,
  wikilinkStem,
  yamlScalar,
} from "./contract";
import {
  collectPeriodData,
  fmtDur,
  periodDataEmpty,
  periodWindow,
  renderDailyJournal,
  renderPeriodBrief,
  renderReportMarkdown,
  reportFileName,
  validateReportCard,
  type PeriodRange,
} from "./report";
import { bytesToDataUrl, dataUrlToBytes, guessMime, humanSize, type Attachment } from "./attachments";

/** 动作执行上下文：当前会话内仍然持有内容的附件（save_attachment 的数据源）。 */
export interface ActionContext {
  attachments: Attachment[];
  /** create_card(from_current)：当前活动 Markdown 的真实路径，由 chat 层提供。 */
  activePath?: string | null;
}

export interface SbAction {
  action: string;
  title?: string;
  filter?: string;
  scope?: string;
  query?: string;
  area?: string;
  project?: string;
  goal?: string;
  topic?: string;
  source?: string;
  priority?: string;
  status?: string;
  due?: string;
  /** GTD waiting-for：负责人（👤 联系人卡名）+ 参与人列表 */
  owner?: string;
  collaborators?: string[];
  tags?: string[];
  icon?: string;
  note?: string;
  /** checkin_habit：replace（默认，纠正/给出完整新注记）或 append（明确追加一场活动）。 */
  noteMode?: "replace" | "append";
  force?: boolean;
  date?: string;
  time?: string;
  attendees?: string[];
  section?: string;
  lines?: string[];
  range?: string;
  offset?: number;
  insights?: string;
  start?: string;
  end?: string;
  /** save/read_attachment：附件文件名。 */
  name?: string;
  /** remember/read_memory：记忆类型（中文标签或英文 type key，默认全局）。 */
  type?: string;
  /** remember：一句话记忆；rewrite 模式下为完整条目清单（每行一条）。 */
  content?: string;
  /** remember：append（默认）/rewrite（全量改写）。 */
  mode?: string;
  /** create_card：note 子类型 / goal 层级 / 创建后补写的属性。 */
  subtype?: string;
  level?: string;
  properties?: Record<string, unknown>;
  from_current?: boolean;
  open?: boolean;
  /** enrich_card：数组字段显式替换（默认合并去重）。 */
  replace?: boolean;
  progress?: number | string;
  deadline?: string;
  frequency?: string;
  evidence?: boolean | string;
  daily_checklist?: string[];
  role?: string;
  org?: string;
  url?: string;
  author?: string;
  description?: string;
}

export interface ActionResult {
  ok: boolean;
  message: string;
  action: string;
  kind: "write" | "query";
  /** read_attachment 带回的库内附件（图/PDF dataUrl 或文本正文）——回喂下一轮多模态输入，持久化照常剥离。 */
  attachment?: Attachment;
  /** create_card：实际新卡路径；open:true 时由 chat 层打开。 */
  createdPath?: string;
  openPath?: string;
  /** 触及卡的契约类型（enrich/rename 回填；chat 层据此按需注入类型记忆）。 */
  touchedType?: string;
}

/** 结构化 vault 接口（Obsidian App 结构兼容；便于 node 侧测试）。 */
export interface VaultApi {
  vault: {
    read(file: { path: string }): Promise<string>;
    modify(file: { path: string }, text: string): Promise<unknown>;
    create(path: string, text: string): Promise<unknown>;
    getAbstractFileByPath(path: string): unknown;
    getMarkdownFiles(): Array<{ path: string; basename: string }>;
    createFolder?(path: string): Promise<unknown>;
    /** 卡片附件（v0.9.1）：二进制写读 + 全文件枚举（getMarkdownFiles 只含 .md）。 */
    createBinary?(path: string, data: ArrayBuffer): Promise<unknown>;
    readBinary?(file: { path: string }): Promise<ArrayBuffer>;
    getFiles?(): Array<{ path: string }>;
    /** rename_card（v0.9.2）：文件/目录重命名；真 TFile/TFolder 入参。 */
    rename?(file: { path: string }, newPath: string): Promise<unknown>;
  };
}

/** create_card 支持的模板族（与 v0.10.6 已部署实现一致）。 */
const NOTE_CARD_SPECS: Record<string, { template: string; prefix: string; directory: string }> = {
  blog: { template: "Blog", prefix: "✍️", directory: "Blog" },
  clip: { template: "Clip", prefix: "📎", directory: "Clip" },
  inspiration: { template: "Inspiration", prefix: "💡", directory: "Inspiration" },
  knowledge: { template: "Knowledge", prefix: "📌", directory: "Knowledge" },
  learning: { template: "Learning", prefix: "📖", directory: "Learning" },
  handbook: { template: "Handbook", prefix: "📋", directory: "Handbook" },
};
const CORE_CARD_SPECS: Record<string, { template: string; prefix: string }> = {
  area: { template: "Areas/Area", prefix: "📂" },
  project: { template: "Projects/Project", prefix: "🚀" },
  habit: { template: "Habits/Habit", prefix: "🔄" },
  contact: { template: "Contacts/Contact", prefix: "👤" },
  topic: { template: "Topics/Topic", prefix: "📓" },
};

/** 仅执行模板中已有明确语义的动态语法；遇到其他 <% %> 宁可拒绝，不原样落一张坏卡。 */
export function renderCardTemplate(template: string, stem: string, date: string, time: string): string | null {
  const compact = date.replace(/-/g, "");
  const replacements: Record<string, string> = {
    "YYYY-MM-DD": date,
    "YYYY-MM-DDTHH:mm": `${date}T${time}`,
    "YYYY-MM-DD HH:mm": `${date} ${time}`,
    YYYY: date.slice(0, 4),
    "YYYY-MM": date.slice(0, 7),
    "YYYY-[Q]Q": `${date.slice(0, 4)}-Q${Math.ceil(Number(date.slice(5, 7)) / 3)}`,
    YYYYMM: compact.slice(0, 6),
  };
  const monthEnd = new Date(Number(date.slice(0, 4)), Number(date.slice(5, 7)), 0).getDate();
  const out = template
    .replace(/<%\s*tp\.file\.title\.replace\(\s*(['"])(.*?)\1\s*,\s*(['"])\3\s*\)\s*%>/g, (_all, _q, prefix) => stem.replace(prefix, ""))
    .replace(/<%\s*tp\.file\.title\s*%>/g, () => stem)
    .replace(/<%\s*tp\.date\.now\(\s*['"]([^'"]+)['"]\s*\)\s*%>/g, (all, format) => replacements[format] ?? all)
    .replace(/<%\s*moment\(\)\.endOf\(['"]month['"]\)\.format\(['"]YYYY-MM-DD['"]\)\s*%>/g, `${date.slice(0, 8)}${String(monthEnd).padStart(2, "0")}`);
  return out.includes("<%") ? null : out;
}

async function runCreateCard(app: VaultApi, act: SbAction, ctx?: ActionContext): Promise<ActionResult> {
  const fail = (message: string): ActionResult => ({ ok: false, action: "create_card", kind: "write", message });
  const type = String(act.type ?? "").trim();
  const subtype = String(act.subtype ?? "").trim();
  const level = String(act.level ?? "").trim();
  const noteSpec = Object.prototype.hasOwnProperty.call(NOTE_CARD_SPECS, subtype) ? NOTE_CARD_SPECS[subtype] : undefined;
  const coreSpec = Object.prototype.hasOwnProperty.call(CORE_CARD_SPECS, type) ? CORE_CARD_SPECS[type] : undefined;
  if (type === "note" && !noteSpec) return fail("笔记 subtype 须为 blog/clip/inspiration/knowledge/learning/handbook");
  if (type === "goal" && !["annual", "quarterly", "monthly", "longterm"].includes(level)) return fail("目标须指定 level: annual/quarterly/monthly/longterm");
  if (type !== "note" && type !== "goal" && !coreSpec) return fail("支持 goal/area/project/habit/contact/topic/note；任务、会议和日记请使用既有专用动作");
  const prefix = type === "note" ? noteSpec!.prefix : type === "goal" ? "🎯" : coreSpec!.prefix;
  let title = Array.from(String(act.title ?? "")
    .replace(/[\x00-\x1f\x7f/\\:*?"<>|\[\]#^]+/g, " ")
    .replace(/\s+/g, " ")
    .trim()).slice(0, 100).join("");
  if (title.startsWith(prefix)) title = title.slice(prefix.length).trim();
  title = title.replace(/^\.+/, "").trim();
  if (!title) return fail("缺少有效 title 参数");
  const { date: today, time } = localNow();
  const date = act.date === undefined ? today : String(act.date).trim();
  if (!validDate(date)) return fail("date 须为真实存在的 YYYY-MM-DD");
  if (act.date !== undefined && type !== "goal") return fail("date 仅用于指定目标所属周期");
  const [year, month] = date.split("-");
  const quarter = `Q${Math.ceil(Number(month) / 3)}`;
  const stem = `${prefix} ${title}`;
  let templatePath = "";
  let path = "";
  if (type === "goal") {
    const template = { annual: "Annual", quarterly: "Quarterly", monthly: "Monthly", longterm: "LongTerm" }[level]!;
    templatePath = `99 Templates/Goals/Goal-${template}.md`;
    const dir = level === "longterm" ? "01 Goals" : level === "annual" ? `01 Goals/${year}` : level === "quarterly" ? `01 Goals/${year}/${quarter}` : `01 Goals/${year}/${quarter}/${month}`;
    path = `${dir}/${stem}.md`;
  } else if (type === "note") {
    templatePath = `99 Templates/Notes/${noteSpec!.template}.md`;
    const dir = noteSpec!.directory;
    path = subtype === "blog"
      ? `05 Notes/${dir}/${today.slice(0, 7).replace("-", "")}/${title}/${stem}.md`
      : subtype === "clip" || subtype === "learning"
        ? `05 Notes/${dir}/${today.slice(0, 4)}/${today.slice(5, 7)}/${stem}.md`
        : `05 Notes/${dir}/${stem}.md`;
  } else {
    templatePath = `99 Templates/${coreSpec!.template}.md`;
    path = type === "area" ? `02 Areas/${title}/${stem}.md`
      : type === "project" ? `03 Projects/${today.slice(0, 4)}/${title}/${stem}.md`
        : type === "habit" ? `07 Habits/${stem}.md`
          : type === "contact" ? `05 Notes/Contacts/${stem}.md`
            : `05 Notes/Topics/${title}/${stem}.md`;
  }
  let source = "";
  if (act.from_current === true) {
    const current = app.vault.getMarkdownFiles().find((f) => f.path === ctx?.activePath);
    if (!current || !current.path.endsWith(".md") || /[\[\]|#\r\n]/.test(current.path)) return fail("没有可关联的当前 Markdown 文件，请先打开来源卡");
    source = current.path.replace(/\.md$/, "");
  }
  const link = `[[${path.replace(/\.md$/, "")}]]`;
  if (app.vault.getAbstractFileByPath(path)) {
    return { ok: true, action: "create_card", kind: "write", touchedType: type, ...(act.open === true ? { openPath: path } : {}), message: `同名卡片已存在（未覆盖）: ${link}${source ? "\n来源关联未写入已有卡片" : ""}` };
  }
  const templateFile = app.vault.getMarkdownFiles().find((f) => f.path === templatePath);
  if (!templateFile) return fail(`找不到卡片模板: ${templatePath}`);
  const rendered = renderCardTemplate(await app.vault.read(templateFile), stem, today, time);
  if (rendered === null) return fail(`模板包含不支持的动态语法，未创建: ${templatePath}`);
  const parsedTemplate = splitFm(rendered);
  const nameField = type === "area" || type === "project" || type === "contact" ? "name" : "title";
  let fm = setField(parsedTemplate.fm, nameField, JSON.stringify(title));
  if (type === "goal") {
    if (level === "annual") fm = setField(fm, "year", year);
    if (level === "quarterly") fm = setField(fm, "quarter", `${year}-${quarter}`);
    if (level === "monthly") {
      fm = setField(fm, "month", `${year}-${month}`);
      fm = setField(fm, "deadline", `${year}-${month}-${String(new Date(Number(year), Number(month), 0).getDate()).padStart(2, "0")}`);
    }
  }
  let content = parsedTemplate.pre.join("\n") + "\n" + fm.join("") + parsedTemplate.body.replace(/^# .+$/m, () => `# ${title}`);
  const renderedFm = parseFm(splitFm(content).fm);
  if (renderedFm.type !== type || (type === "note" && renderedFm.subtype !== subtype) || (type === "goal" && renderedFm.level !== level)) return fail("模板类型与请求不一致，未创建");
  const errs = validateCard(path, renderedFm);
  if (errs.length) return fail(`创建未执行（校验失败）: ${errs.join("；")}`);
  if (source) {
    const sourceLine = `- 来源：[[${source}]]`;
    content = type === "note" && subtype === "blog" && /^##\s+.*参考资料.*$/m.test(content)
      ? content.replace(/(^##\s+.*参考资料.*$)/m, (heading) => `${heading}\n\n${sourceLine}`)
      : content.replace(/\s*$/, "") + `\n\n## 关联来源\n\n${sourceLine}\n`;
  }
  await ensureDir(app, path);
  await app.vault.create(path, content);
  return { ok: true, action: "create_card", kind: "write", touchedType: type, createdPath: path, ...(act.open === true ? { openPath: path } : {}), message: `已创建: ${link}${source ? `\n已关联来源: [[${source}]]` : ""}` };
}

/** 月份目录可能不存在（新月/新库首次建卡）；逐级兜底建目录，已存在静默。 */
export async function ensureDir(app: VaultApi, filePath: string): Promise<void> {
  if (!app.vault.createFolder) return;
  const segs = filePath.split("/").slice(0, -1);
  let cur = "";
  for (const s of segs) {
    cur = cur ? `${cur}/${s}` : s;
    try {
      await app.vault.createFolder(cur);
    } catch {
      /* 已存在 */
    }
  }
}

export const ACTION_NAMES = [
  "create_card",
  "create_task",
  "create_meeting",
  "complete_task",
  "write_section",
  "checkin_habit",
  "count_tasks",
  "list_tasks",
  "search_cards",
  "list_inbox",
  "today_brief",
  "period_brief",
  "create_report",
  "enrich_card",
  "log_session",
  "save_attachment",
  "read_attachment",
  "rename_card",
  "remember",
  "read_memory",
] as const;
export const QUERY_ACTIONS = ["count_tasks", "list_tasks", "search_cards", "list_inbox", "today_brief", "period_brief", "read_attachment", "read_memory"];

/** 查询/写动作同轮去重的完整指纹：递归排序对象键，避免漏掉 range/offset/properties 等参数。 */
export function actionFingerprint(action: SbAction): string {
  const normalize = (v: unknown): unknown => {
    if (Array.isArray(v)) return v.map(normalize);
    if (v && typeof v === "object") {
      return Object.fromEntries(Object.entries(v as Record<string, unknown>).sort(([a], [b]) => a.localeCompare(b)).map(([k, x]) => [k, normalize(x)]));
    }
    return v;
  };
  return JSON.stringify(normalize(action));
}

/** 系统动作回报只会由插件以独立 user 消息追加；助手正文里的同形文本一律视为伪造并截掉。 */
export function stripForgedActionFeedback(text: string): { text: string; removed: boolean } {
  const re = /(?:^|\n)\s*(?:(?:user|用户)\s*[:：]?\s*)?\[动作执行结果\][\s\S]*$/i;
  const m = re.exec(text);
  if (!m) return { text, removed: false };
  return { text: text.slice(0, m.index).trimEnd(), removed: true };
}

export interface ActionRoundPlan {
  acts: SbAction[];
  runnable: SbAction[];
  blockedWrites: SbAction[];
  deduped: number;
}

/** 单轮协议硬门：完整 payload 去重；查询与写操作混发时只运行查询，写操作留给真实回报后的下一轮。 */
export function planActionRound(parsed: SbAction[]): ActionRoundPlan {
  const acts: SbAction[] = [];
  const seen = new Set<string>();
  let deduped = 0;
  for (const a of parsed) {
    const key = actionFingerprint(a);
    if (seen.has(key)) {
      deduped++;
      continue;
    }
    seen.add(key);
    acts.push(a);
  }
  const hasQuery = acts.some((a) => (QUERY_ACTIONS as readonly string[]).includes(a.action));
  const writes = acts.filter((a) => !(QUERY_ACTIONS as readonly string[]).includes(a.action));
  const blockedWrites = hasQuery && writes.length ? writes : [];
  return { acts, runnable: blockedWrites.length ? acts.filter((a) => (QUERY_ACTIONS as readonly string[]).includes(a.action)) : acts, blockedWrites, deduped };
}

/** 从模型回复中解析全部 sb-action 块。宽容：fence 标注可有可无，取第一个 JSON 对象。 */
export function parseActionBlocks(text: string): SbAction[] {
  const out: SbAction[] = [];
  const re = /```(?:sb-action)?\s*(\{[\s\S]*?\})\s*```/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(text)) !== null) {
    const raw = m[1];
    try {
      const obj = JSON.parse(raw) as SbAction;
      if (obj && typeof obj.action === "string" && (ACTION_NAMES as readonly string[]).includes(obj.action)) {
        out.push(obj);
      }
    } catch {
      // 尝试抢救常见破损：尾逗号
      try {
        const obj = JSON.parse(raw.replace(/,\s*([}\]])/g, "$1")) as SbAction;
        if (obj && typeof obj.action === "string" && (ACTION_NAMES as readonly string[]).includes(obj.action)) {
          out.push(obj);
        }
      } catch {
        /* 整块放弃，由调用方统计报告 */
      }
    }
  }
  return out;
}

function isFile(x: unknown): x is { path: string } {
  return typeof x === "object" && x !== null && "path" in x;
}

/** 路径 → 可点击 wikilink（目标省 .md，显示用文件名）；消息既是给用户看的也是回喂模型的。
 * display 可能来自卡片 title（任意文本），先剥 wikilink 语法字符防提前闭合注入。 */
/** 列表/回报渲染：卡片有 icon 字段时以「icon 标题」形式展示（契约可选字段）。 */
function withIcon(fm: Record<string, unknown>, name: string): string {
  const ic = String(fm.icon ?? "").trim();
  return ic ? `${ic} ${name}` : name;
}

function cardLink(path: string, display?: string): string {
  const target = path.replace(/\.md$/, "");
  const stem = (display ?? target.split("/").pop()!).replace(/[[\]|\r\n]/g, "").trim() || target.split("/").pop()!;
  return `[[${target}|${stem}]]`;
}

/** 词表轻量加载：有 metadataCache 时零 I/O（type/basename 即够），否则回退全量读盘。 */
export async function loadVocab(
  app: VaultApi & {
    metadataCache?: { getFileCache(f: { path: string }): { frontmatter?: Record<string, unknown> } | null };
  },
): Promise<CardRow[]> {
  const mc = app.metadataCache;
  if (!mc) return loadCards(app);
  const roots = Object.values(TYPE_ROOTS);
  const rows: CardRow[] = [];
  for (const f of app.vault.getMarkdownFiles()) {
    if (!f.path.endsWith(".md") || f.path.startsWith(".claude")) continue;
    if (!roots.some((r) => f.path.startsWith(r + "/"))) continue;
    const fm = mc.getFileCache(f)?.frontmatter ?? {};
    rows.push({ path: f.path, basename: f.basename, fm });
  }
  return rows;
}

/** 词表只收活跃卡：归档卡（如已归档的旧领域）不再是合法 area/project/goal 候选。 */
const liveVocab = (rows: CardRow[], t: string) =>
  rows.filter((r) => String(r.fm.type) === t && String(r.fm.archived ?? "") !== "true");

/** 联系人卡名惯例带 emoji 装饰前缀（👤 张三），用户/模型只说人名：比对按去前缀纯名，落盘 wikilink 用完整 basename。 */
const plainName = (b: string) => b.replace(/^[^\p{L}\p{N}]+/u, "").trim();

/** 受控词表快照：领域/项目/目标/主题卡名（供 create_task 语义关联与系统提示注入）。 */
export function vocabSection(rows: CardRow[]): string {
  const names = (t: string) => liveVocab(rows, t).map((r) => r.basename);
  const markDup = (xs: string[]) => {
    const seen = new Set<string>();
    return xs.map((x) => (seen.has(x) ? `${x}(同名多张，建议全路径)` : (seen.add(x), x)));
  };
  const areas = markDup(names("area"));
  const projects = markDup(names("project"));
  const goals = markDup(names("goal"));
  const topics = markDup(names("topic"));
  if (!areas.length && !projects.length && !goals.length && !topics.length) return "";
  const cap = (xs: string[]) => (xs.length > 20 ? [...xs.slice(0, 20), `…共${xs.length}个`] : xs);
  const lines = ["库内卡片词表（area/project/goal/topic 只能引用以下卡名，禁止编造）："];
  if (areas.length) lines.push(`- 领域（area）: ${cap(areas).join("、")}`);
  if (projects.length) lines.push(`- 项目（project）: ${cap(projects).join("、")}`);
  if (goals.length) lines.push(`- 目标（goal）: ${cap(goals).join("、")}`);
  if (topics.length) lines.push(`- 主题（topic）: ${cap(topics).join("、")}`);
  return lines.join("\n");
}

async function runCreateTask(app: VaultApi, act: SbAction): Promise<ActionResult> {
  const title = (act.title ?? "").trim();
  const path = taskFileName(title);
  const link = cardLink(path);
  if (isFile(app.vault.getAbstractFileByPath(path))) {
    // 幂等跳过时语义关联字段没被应用——明确告知补挂路径，别让用户以为已关联
    const semantic = act.area !== undefined || act.project !== undefined || act.goal !== undefined || act.topic !== undefined || act.source !== undefined || act.due !== undefined || act.owner !== undefined || act.collaborators !== undefined;
    return {
      ok: true,
      action: "create_task",
      kind: "write",
      message: `今日同名任务已存在（幂等跳过）: ${link}${semantic ? "\n语义关联字段未应用（幂等跳过），如需补挂请用 enrich_card" : ""}`,
    };
  }
  // 捕获即分诊：语义关联字段按受控词表校验；无效词不阻塞捕获——忽略并在回报中说明
  const all = await loadVocab(app);
  const byType = (t: string) => liveVocab(all, t);
  const dups: string[] = [];
  const resolveOpt = (raw: string | undefined, rows: CardRow[]): { link: string; bad: boolean } => {
    if (raw === undefined || raw === "") return { link: "", bad: false };
    const stem = wikilinkStem(raw);
    const hits = rows.filter((r) => r.basename === stem);
    if (hits.length === 1) return { link: `[[${stem}]]`, bad: false };
    if (hits.length > 1) dups.push(`${stem}（${hits.map((h) => h.path).join(" / ")}）`);
    return { link: "", bad: true };
  };
  const area = resolveOpt(act.area, byType("area"));
  const project = resolveOpt(act.project, byType("project"));
  const goal = resolveOpt(act.goal, byType("goal"));
  const topic = resolveOpt(act.topic, byType("topic"));
  // owner：受控词表（👤 联系人卡）——委托他人时才填，空 = 自己；按去前缀纯名双向匹配
  const ownerStem = act.owner === undefined || act.owner === "" ? "" : wikilinkStem(String(act.owner));
  const ownerHits = ownerStem ? byType("contact").filter((r) => plainName(r.basename) === plainName(ownerStem)) : [];
  if (ownerStem && ownerHits.length > 1) dups.push(`${ownerStem}（${ownerHits.map((h) => h.path).join(" / ")}）`);
  const owner = { link: ownerHits.length === 1 ? `[[${ownerHits[0].basename}]]` : "" };
  // source 是任意库内卡 stem（不限词表）——从阅读材料派生练习等场景用，与 sb.py capture_task --source 同源
  const source = resolveOpt(act.source, app.vault.getMarkdownFiles().map((f) => ({ path: f.path, basename: f.basename, fm: {} })));
  const ignored: string[] = [];
  if (area.bad) ignored.push(`area=${act.area}`);
  if (project.bad) ignored.push(`project=${act.project}`);
  if (goal.bad) ignored.push(`goal=${act.goal}`);
  if (topic.bad) ignored.push(`topic=${act.topic}`);
  if (source.bad) ignored.push(`source=${act.source}`);
  if (ownerStem && ownerHits.length !== 1) ignored.push(`owner=${act.owner}（须为 👤 联系人卡名）`);
  const priority = act.priority !== undefined && (ENUMS.task.priority as readonly string[]).includes(act.priority) ? act.priority : undefined;
  if (act.priority !== undefined && priority === undefined) ignored.push(`priority=${act.priority}`);
  // due（v0.10.5）：未指定时由 newTaskContent 默认播种当日（用户拍板：新建当天首页可见，未完成次日进逾期属预期）；格式非法不阻塞捕获，忽略并说明
  const due = act.due !== undefined ? String(act.due).trim() : "";
  if (due && !validDue(due)) {
    ignored.push(`due=${act.due}`);
  }
  const appliedDue = due && validDue(due) ? due : localNow().date;
  const content = newTaskContent(title, {
    ...(area.link ? { area: area.link } : {}),
    ...(project.link ? { project: project.link } : {}),
    ...(goal.link ? { goal: goal.link } : {}),
    ...(topic.link ? { topic: topic.link } : {}),
    ...(source.link ? { source: source.link } : {}),
    ...(owner.link ? { owner: owner.link } : {}),
    ...(priority ? { priority } : {}),
    due: appliedDue,
    ...(Array.isArray(act.collaborators) && act.collaborators.length
      ? { collaborators: act.collaborators.map((c) => cleanTag(wikilinkStem(String(c)))).filter(Boolean) }
      : {}),
    ...(Array.isArray(act.tags) && act.tags.length ? { tags: act.tags } : {}),
  });
  const errs = validateCard(path, parseFm(splitFm(content).fm));
  if (errs.length) {
    return { ok: false, action: "create_task", kind: "write", message: `创建未执行（校验失败）: ${errs.join("；")}` };
  }
  await ensureDir(app, path);
  await app.vault.create(path, content);
  const note = [
    ...(ignored.length ? [`未应用字段: ${ignored.join("、")}（area/project/goal/topic 须为现有卡名；priority/due 须合法）`] : []),
    ...(source.bad ? ["source 未关联：须为库内唯一卡片的完整文件 stem（含类型 emoji），裸标题、片段或重名均不会落链；可用 write_section 补正文双链"] : []),
    ...(dups.length ? [`词表同名多张无法唯一定位，未自动关联: ${dups.join("；")}`] : []),
  ].map((s) => `\n${s}`).join("");
  return { ok: true, action: "create_task", kind: "write", message: `已创建: ${link}｜due ${appliedDue}${note}` };
}

const TIME_RE = /^([01]\d|2[0-3]):[0-5]\d(-([01]\d|2[0-3]):[0-5]\d)?$/;
/** due 兼收可选时刻（空格分隔，与 Obsidian datetime 属性同形）；日历真实性由 validDue 统一校验。 */

/** sessions 列表追加一条（块缺失则新建；条目恒加引号防日期歧义）。任意残值形态先归一成块列表：
 * flow 序列（单行/多行）、标量、>/| 折叠块——这些后面接块条目是非法 YAML，会整卡丢 frontmatter。
 * 全部条目格式合法时按起始时间排序（补录昨天的时段不会留下永久的乱序 WARN）。 */
function appendSession(fmLines: string[], entry: string): string[] {
  const quote = (e: string) => `  - "${e}"\n`;
  const unquote = (s: string) => s.trim().replace(/^["']|["']$/g, "");
  const out = [...fmLines];
  for (let i = 0; i < out.length; i++) {
    if (!/^sessions:/.test(out[i])) continue;
    const inlineVal = out[i].replace(/^sessions:\s*/, "").trim();
    let j = i + 1;
    let items: string[] = [];
    if (inlineVal.startsWith("[")) {
      items = inlineVal.replace(/^\[|\]$/g, "").split(",").map(unquote).filter(Boolean);
      if (!inlineVal.endsWith("]")) {
        for (let k = j; k < out.length; k++) {
          const t = out[k].trim();
          if (!/^\s/.test(out[k]) && t !== "]") break; // 未闭合 flow 遇顶格键：按已收条目收尾
          j = k + 1;
          if (t === "]") break;
          t.replace(/\]$/, "").split(",").map(unquote).filter(Boolean).forEach((s) => items.push(s));
          if (t.endsWith("]")) break;
        }
      }
    } else if (/^[>|]/.test(inlineVal)) {
      for (let k = j; k < out.length; k++) {
        if (!/^\s+\S/.test(out[k])) break;
        const t = unquote(out[k]);
        if (t) items.push(t);
        j = k + 1;
      }
    } else if (inlineVal && !inlineVal.startsWith("#")) {
      // 标量残值；行尾注释（sessions: # xx）按无残值处理，保留块条目
      items = [unquote(inlineVal)].filter(Boolean);
    }
    while (j < out.length && /^\s*-\s/.test(out[j])) {
      const it = unquote(out[j].replace(/^\s*-\s*/, ""));
      if (it) items.push(it);
      j++;
    }
    items.push(entry);
    if (items.every((e) => SESSION_RE.test(e))) {
      items.sort((a, b) => (a.slice(0, 16) < b.slice(0, 16) ? -1 : a.slice(0, 16) > b.slice(0, 16) ? 1 : 0));
    }
    out.splice(i, j - i, `sessions:\n`, ...items.map(quote));
    return out;
  }
  if (out.length && !out[out.length - 1].endsWith("\n")) out[out.length - 1] += "\n";
  return out.concat([`sessions:\n`, quote(entry)]);
}

/** 删除标量字段行（activeSince 等无后续块的字段）。 */
function clearField(fmLines: string[], field: string): string[] {
  return fmLines.filter((l) => !l.startsWith(field + ":"));
}

async function runCreateMeeting(app: VaultApi, act: SbAction): Promise<ActionResult> {
  const title = (act.title ?? "").trim();
  const date = (act.date ?? "").trim();
  const time = (act.time ?? "").trim();
  if (date && !validDate(date)) {
    return { ok: false, action: "create_meeting", kind: "write", message: "date 须为 YYYY-MM-DD" };
  }
  if (time && !TIME_RE.test(time)) {
    return { ok: false, action: "create_meeting", kind: "write", message: "time 须为 HH:MM 或 HH:MM-HH:MM" };
  }
  const path = meetingFileName(title, date);
  const link = cardLink(path);
  if (isFile(app.vault.getAbstractFileByPath(path))) {
    return { ok: true, action: "create_meeting", kind: "write", message: `该日同名会议已存在（幂等跳过）: ${link}` };
  }
  // 受控词表校验与 create_task 同源：无效词忽略不阻塞，回报说明
  const all = await loadVocab(app);
  const byType = (t: string) => liveVocab(all, t);
  const dups: string[] = [];
  const resolveOpt = (raw: string | undefined, rows: CardRow[]) => {
    if (raw === undefined || raw === "") return "";
    const stem = wikilinkStem(raw);
    const hits = rows.filter((r) => r.basename === stem);
    if (hits.length === 1) return `[[${stem}]]`;
    if (hits.length > 1) dups.push(`${stem}（${hits.map((h) => h.path).join(" / ")}）`);
    return "";
  };
  const area = resolveOpt(act.area, byType("area"));
  const project = resolveOpt(act.project, byType("project"));
  const topic = resolveOpt(act.topic, byType("topic"));
  const ignored: string[] = [];
  if (act.area && !area) ignored.push(`area=${act.area}`);
  if (act.project && !project) ignored.push(`project=${act.project}`);
  if (act.topic && !topic) ignored.push(`topic=${act.topic}`);
  const attendees = Array.isArray(act.attendees) ? act.attendees.map((a) => String(a ?? "").trim()).filter(Boolean) : [];
  const content = newMeetingContent(title, {
    ...(date ? { date } : {}),
    ...(time ? { time } : {}),
    ...(attendees.length ? { attendees } : {}),
    ...(area ? { area } : {}),
    ...(project ? { project } : {}),
    ...(topic ? { topic } : {}),
    ...(Array.isArray(act.tags) && act.tags.length ? { tags: act.tags } : {}),
  });
  const errs = validateCard(path, parseFm(splitFm(content).fm));
  if (errs.length) {
    return { ok: false, action: "create_meeting", kind: "write", message: `创建未执行（校验失败）: ${errs.join("；")}` };
  }
  await ensureDir(app, path);
  await app.vault.create(path, content);
  const note = [
    ...(ignored.length ? [`忽略不在词表的字段: ${ignored.join("、")}（area/project/topic 须为库内现有卡名）`] : []),
    ...(dups.length ? [`词表同名多张无法唯一定位，未自动关联: ${dups.join("；")}`] : []),
  ].map((s) => `\n${s}`).join("");
  return { ok: true, action: "create_meeting", kind: "write", message: `已创建会议: ${link}${note}` };
}

const MAX_WS_LINES = 8;
const MAX_WS_LINE_LEN = 200;

/** 正文节追加：只往指定节末尾插行（节头锚定整行，防「关联笔记」式误匹配），不碰已有内容与 frontmatter；
 * 相同行已存在自动跳过（幂等明示）；写后跑一遍契约校验兜底。 */
async function runWriteSection(app: VaultApi, act: SbAction): Promise<ActionResult> {
  const q = (act.query ?? act.title ?? "").trim();
  if (!q) return { ok: false, action: "write_section", kind: "write", message: "缺少 query 参数（卡片标题片段）" };
  const section = String(act.section ?? "")
    .replace(/[\r\n#]/g, "")
    .trim()
    .slice(0, 20);
  if (!section) return { ok: false, action: "write_section", kind: "write", message: "缺少 section 参数（正文节名，如 描述/行动步骤/决议）" };
  const lines = (Array.isArray(act.lines) ? act.lines : [])
    .map((l) => String(l ?? "").replace(/\r/g, "").replace(/^#+\s*/, "").replace(/[\r\n]+/g, " ").trimEnd())
    .filter((l) => l.trim())
    .map((l) => l.slice(0, MAX_WS_LINE_LEN))
    .slice(0, MAX_WS_LINES);
  // 代码围栏能闭合/打断节内 dataview 块——整行拒绝并明示，不静默丢弃
  const fenced = lines.filter((l) => l.includes("```"));
  const safeLines = lines.filter((l) => !l.includes("```"));
  if (!safeLines.length) {
    return { ok: false, action: "write_section", kind: "write", message: "lines 全部含代码围栏（```），拒绝写入" };
  }
  if (!lines.length) return { ok: false, action: "write_section", kind: "write", message: "缺少 lines 参数（要追加的行，≤8 行）" };
  const all = await loadCards(app);
  const typedHit = (r: CardRow) => {
    const t = String(r.fm.type ?? "");
    return TYPE_ROOTS[t] !== undefined && r.path.startsWith(TYPE_ROOTS[t] + "/") && !r.path.startsWith("05 Notes/Handbook/");
  };
  const hits = all.filter((r) => r.basename.includes(q) && typedHit(r));
  if (hits.length === 0) {
    return { ok: false, action: "write_section", kind: "write", message: `未找到匹配「${q}」的卡片` };
  }
  if (hits.length > 1) {
    const names = hits.slice(0, 5).map((r) => r.path).join(" / ");
    return { ok: false, action: "write_section", kind: "write", message: `匹配到 ${hits.length} 张（${names}…），请用更完整的标题` };
  }
  // 真 TFile（v0.6.7 纪律）；理论上必命中，防御性显式失败优于非空断言崩溃成「执行异常」
  const file = app.vault.getMarkdownFiles().find((f) => f.path === hits[0].path);
  if (!file) return { ok: false, action: "write_section", kind: "write", message: `卡片枚举失败: ${hits[0].path}` };
  const text = await app.vault.read(file);
  const esc = section.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const hdr = new RegExp(`^## ${esc}[ \\t]*$`, "m").exec(text);
  let insertAt: number;
  let sectionText: string;
  if (hdr) {
    const rest = text.slice(hdr.index + hdr[0].length);
    const next = rest.search(/^## /m);
    insertAt = next < 0 ? text.length : hdr.index + hdr[0].length + next;
    sectionText = text.slice(hdr.index, insertAt);
  } else {
    insertAt = text.length;
    sectionText = "";
  }
  // 幂等按整行相等判断——子串匹配会把「- [ ] 写」误判为已有「- [ ] 写方案」的重复
  const existing = new Set(sectionText.split("\n").map((x) => x.trim()));
  const fresh = safeLines.filter((l) => !existing.has(l.trim()));
  const dup = safeLines.length - fresh.length;
  if (!fresh.length) {
    return { ok: true, action: "write_section", kind: "write", message: `内容已存在（幂等跳过）: ${cardLink(file.path)} § ${section}` };
  }
  const block = hdr
    ? text.slice(0, insertAt).replace(/\s+$/, "") + "\n\n" + fresh.join("\n") + "\n\n" + (insertAt < text.length ? text.slice(insertAt) : "")
    : text.replace(/\s+$/, "") + `\n\n## ${section}\n\n` + fresh.join("\n") + "\n";
  const errs = validateCard(file.path, parseFm(splitFm(block).fm));
  if (errs.length) {
    return { ok: false, action: "write_section", kind: "write", message: `写入未执行（校验失败）: ${errs.join("；")}` };
  }
  await app.vault.modify(file, block);
  const shown = fresh.map((l) => `  + ${l.slice(0, 60)}${l.length > 60 ? "…" : ""}`).join("\n");
  const fenceNote = fenced.length ? `（${fenced.length} 行含代码围栏被拒）` : "";
  return {
    ok: true,
    action: "write_section",
    kind: "write",
    message: `已写入: ${cardLink(file.path)} § ${section} 追加 ${fresh.length} 行${dup ? `（${dup} 行已存在跳过）` : ""}${fenceNote}\n${shown}`,
  };
}

async function runCompleteTask(app: VaultApi, query: string): Promise<ActionResult> {
  const hits = app.vault
    .getMarkdownFiles()
    .filter((f) => f.path.startsWith("06 Tasks/") && f.basename.includes(query));
  if (hits.length === 0) {
    return { ok: false, action: "complete_task", kind: "write", message: `未找到匹配「${query}」的任务` };
  }
  if (hits.length > 1) {
    const names = hits.slice(0, 5).map((f) => f.basename).join(" / ");
    return { ok: false, action: "complete_task", kind: "write", message: `匹配到 ${hits.length} 个（${names}…），请用完整标题` };
  }
  const file = hits[0];
  const original = await app.vault.read(file);
  const { pre, fm, body } = splitFm(original);
  const parsed = parseFm(fm);
  if (String(parsed.status) === "done" && parsed.completedAt) {
    return { ok: true, action: "complete_task", kind: "write", message: `已完成于 ${parsed.completedAt}（幂等跳过）: ${cardLink(file.path, withIcon(parsed, file.basename))}` };
  }
  let lines = setField(fm, "status", "done");
  const { date, time } = localNow();
  lines = setField(lines, "completedAt", yamlScalar(`${date} ${time}`));
  // 投入结算：有未结工作段落一条 session（<1 分钟丢弃），activeSince 一并清除（畸形值也清，防 done 卡残留）
  const activeSince = String(parsed.activeSince ?? "");
  const closed: string[] = [];
  let droppedNote = "";
  if (activeSince) {
    const end = `${date} ${time}`;
    if (validStamp(activeSince) && end > activeSince) {
      lines = appendSession(lines, `${activeSince} ~ ${end}`);
      closed.push(`${activeSince} ~ ${end}（${sessionMinutes(`${activeSince} ~ ${end}`)} 分钟）`);
    } else if (validStamp(activeSince)) {
      droppedNote = "\nactiveSince 已清除（时段不足一分钟，未记 session）";
    } else {
      droppedNote = `\nactiveSince=${activeSince} 值非法，已清除（未记 session）`;
    }
    lines = clearField(lines, "activeSince");
  }
  const nextText = pre.join("\n") + "\n" + lines.join("") + body;
  const errs = validateCard(file.path, parseFm(splitFm(nextText).fm));
  if (errs.length) {
    return { ok: false, action: "complete_task", kind: "write", message: `完成未执行（校验失败）: ${errs.join("；")}` };
  }
  await app.vault.modify(file, nextText);
  const tail = (closed.length ? `\n投入已结算: ${closed.join("；")}` : "") + droppedNote;
  return { ok: true, action: "complete_task", kind: "write", message: `已完成: ${cardLink(file.path, withIcon(parsed, file.basename))}${tail}` };
}

/** 补录投入时段：用户说「我两点到三点半在做 X」时直接落一条 session（主路径——
 * 人不会每次都向助手报开始/结束，事后补录比实时打卡更可靠）。幂等按整条目去重。 */
async function runLogSession(app: VaultApi, act: SbAction): Promise<ActionResult> {
  const q = (act.query ?? act.title ?? "").trim();
  if (!q) return { ok: false, action: "log_session", kind: "write", message: "缺少 query 参数（任务标题片段）" };
  const start = String(act.start ?? "").trim();
  const end = String(act.end ?? "").trim();
  if (!SESSION_STAMP_RE.test(start) || !SESSION_STAMP_RE.test(end)) {
    return { ok: false, action: "log_session", kind: "write", message: "start/end 须为 YYYY-MM-DD HH:MM（如 2026-11-19 14:00）" };
  }
  if (!validStamp(start) || !validStamp(end)) {
    return { ok: false, action: "log_session", kind: "write", message: "start/end 日期不存在（如 2026-02-31），请核实" };
  }
  if (end <= start) {
    return { ok: false, action: "log_session", kind: "write", message: "end 须晚于 start（0 分钟时段无意义）" };
  }
  if (stampMs(end) - stampMs(start) > 24 * 60 * 60000) {
    return { ok: false, action: "log_session", kind: "write", message: "时段超过 24 小时——请拆分成多段或核实时间" };
  }
  const hits = app.vault
    .getMarkdownFiles()
    .filter((f) => f.path.startsWith("06 Tasks/") && f.basename.includes(q));
  if (hits.length === 0) {
    return { ok: false, action: "log_session", kind: "write", message: `未找到匹配「${q}」的任务` };
  }
  if (hits.length > 1) {
    const names = hits.slice(0, 5).map((f) => f.basename).join(" / ");
    return { ok: false, action: "log_session", kind: "write", message: `匹配到 ${hits.length} 个（${names}…），请用完整标题` };
  }
  const file = hits[0];
  const original = await app.vault.read(file);
  const { pre, fm, body } = splitFm(original);
  const parsed = parseFm(fm);
  if (String(parsed.type ?? "") !== "task") {
    return { ok: false, action: "log_session", kind: "write", message: `${file.basename} 不是任务卡` };
  }
  const entry = `${start} ~ ${end}`;
  const sessions = (Array.isArray(parsed.sessions) ? parsed.sessions : parsed.sessions ? [parsed.sessions] : []).map(String);
  if (sessions.includes(entry)) {
    return { ok: true, action: "log_session", kind: "write", message: `该时段已记录（幂等跳过）: ${entry} · ${cardLink(file.path, withIcon(parsed, file.basename))}` };
  }
  const lines = appendSession(fm, entry);
  const nextText = pre.join("\n") + "\n" + lines.join("") + body;
  const errs = validateCard(file.path, parseFm(splitFm(nextText).fm));
  if (errs.length) {
    return { ok: false, action: "log_session", kind: "write", message: `写入未执行（校验失败）: ${errs.join("；")}` };
  }
  await app.vault.modify(file, nextText);
  return { ok: true, action: "log_session", kind: "write", message: `已记录投入 ${entry}（${sessionMinutes(entry)} 分钟）: ${cardLink(file.path, withIcon(parsed, file.basename))}` };
}

/** 附件文件名清洗：剥目录穿越/控制字符/文件系统非法符号与 wikilink 语法字符（#^[]），
 * 保扩展名，≤80 字符；空返回 null。 */
function sanitizeAssetName(name: string): string | null {
  const base = name.split("/").pop() ?? "";
  const cleaned = base
    .replace(/[\x00-\x1f<>:"\\|?*#^[\]]/g, "_")
    .replace(/\s+/g, " ")
    .trim()
    .replace(/^[.\s]+/, "");
  if (!cleaned || cleaned === "." || cleaned === "..") return null;
  if (cleaned.length <= 80) return cleaned;
  const dot = cleaned.lastIndexOf(".");
  // 扩展名（含点）超 20 字符视为无扩展名；否则截主干保尾扩展，杜绝重复拼接
  if (dot <= 0 || dot < cleaned.length - 20) return cleaned.slice(0, 80);
  const ext = cleaned.slice(dot);
  return cleaned.slice(0, 80 - ext.length) + ext;
}

function bytesEqual(a: Uint8Array, b: Uint8Array): boolean {
  return a.length === b.length && a.every((v, i) => v === b[i]);
}

/** save_attachment：把会话中用户贴入的附件落进卡片就近 _assets/（AGENTS.md §7 规则，
 * 与 Obsidian attachmentFolderPath 同路径）并在正文插入 ![[嵌入]]。
 * 同名同字节幂等（只补嵌入）；同名不同字节自动 -N 后缀明示，永不覆盖。 */
async function runSaveAttachment(app: VaultApi, act: SbAction, ctx?: ActionContext): Promise<ActionResult> {
  const fail = (message: string): ActionResult => ({ ok: false, action: "save_attachment", kind: "write", message });
  const q = (act.query ?? act.title ?? "").trim();
  if (!q) return fail("缺少 query 参数（卡片标题片段）");
  if (!app.vault.createBinary) return fail("此环境不支持二进制写入");
  const atts = (ctx?.attachments ?? []).filter((a) => a.dataUrl || (a.kind === "text" && a.text));
  if (!atts.length) return fail("当前会话没有可保存的附件（用户须先在输入框贴入文件）");
  const want = String(act.name ?? "").trim();
  const att = want ? atts.find((a) => a.name === want) : atts.length === 1 ? atts[0] : undefined;
  if (!att) {
    return fail(`未指定或未命中附件（当前会话附件: ${atts.map((a) => a.name).join("、")}）`);
  }
  const safe = sanitizeAssetName(att.name);
  if (!safe) return fail(`附件文件名非法: ${att.name}`);
  const all = await loadCards(app);
  const typedHit = (r: CardRow) => {
    const t = String(r.fm.type ?? "");
    return TYPE_ROOTS[t] !== undefined && r.path.startsWith(TYPE_ROOTS[t] + "/") && !r.path.startsWith("05 Notes/Handbook/");
  };
  const hits = all.filter((r) => r.basename.includes(q) && typedHit(r));
  if (!hits.length) return fail(`未找到匹配「${q}」的卡片`);
  if (hits.length > 1) {
    return fail(`匹配到 ${hits.length} 张（${hits.slice(0, 5).map((r) => r.path).join(" / ")}…），请用更完整的标题`);
  }
  const file = app.vault.getMarkdownFiles().find((f) => f.path === hits[0].path);
  if (!file) return fail(`卡片枚举失败: ${hits[0].path}`);
  const dir = file.path.includes("/") ? file.path.slice(0, file.path.lastIndexOf("/")) : "";
  const assetsDir = dir ? `${dir}/_assets` : "_assets";
  const bytes = att.kind === "text" ? new TextEncoder().encode(att.text ?? "") : dataUrlToBytes(att.dataUrl ?? "");
  let finalName = safe;
  let suffixNote = "";
  let needWrite = true;
  const existsAt = (n: string) => isFile(app.vault.getAbstractFileByPath(`${assetsDir}/${n}`));
  if (existsAt(safe)) {
    const tfile = app.vault.getAbstractFileByPath(`${assetsDir}/${safe}`);
    const cur = app.vault.readBinary && tfile ? new Uint8Array(await app.vault.readBinary(tfile as { path: string })) : null;
    if (cur && bytesEqual(cur, bytes)) {
      needWrite = false; // 同字节幂等：文件不重写，只确保嵌入链接
    } else {
      const dot = safe.lastIndexOf(".");
      for (let n = 2; n < 100; n++) {
        const cand = dot > 0 ? `${safe.slice(0, dot)}-${n}${safe.slice(dot)}` : `${safe}-${n}`;
        if (!existsAt(cand)) {
          finalName = cand;
          break;
        }
      }
      suffixNote = `（同名不同内容，已存为 ${finalName}）`;
    }
  }
  if (needWrite) {
    await ensureDir(app, `${assetsDir}/${finalName}`);
    await app.vault.createBinary(`${assetsDir}/${finalName}`, bytes.buffer as ArrayBuffer);
  }
  const text = await app.vault.read(file);
  const embed = `![[${finalName}]]`;
  const embedRe = new RegExp(`!\\[\\[${finalName.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(\\|[^\\]]*)?\\]\\]`);
  let nextText = text;
  let embedNote = "";
  if (embedRe.test(text)) {
    embedNote = "嵌入已存在";
  } else {
    const section = String(act.section ?? "附件").replace(/[\r\n#]/g, "").trim().slice(0, 20) || "附件";
    const esc = section.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const hdr = new RegExp(`^## ${esc}[ \\t]*$`, "m").exec(text);
    nextText = hdr
      ? (() => {
          const rest = text.slice(hdr.index + hdr[0].length);
          const next = rest.search(/^## /m);
          const insertAt = next < 0 ? text.length : hdr.index + hdr[0].length + next;
          return text.slice(0, insertAt).replace(/\s+$/, "") + `\n\n${embed}\n\n` + (insertAt < text.length ? text.slice(insertAt) : "");
        })()
      : text.replace(/\s+$/, "") + `\n\n## ${section}\n\n${embed}\n`;
    const errs = validateCard(file.path, parseFm(splitFm(nextText).fm));
    if (errs.length) return fail(`写入未执行（校验失败）: ${errs.join("；")}`);
    await app.vault.modify(file, nextText);
    embedNote = `嵌入已加入 § ${section}`;
  }
  return {
    ok: true,
    action: "save_attachment",
    kind: "write",
    message: `已保存: ${finalName} → ${assetsDir}/${finalName}${suffixNote}${needWrite ? "" : "（同内容已存在，未重复写入）"} · ${embedNote} ${cardLink(file.path)}`,
  };
}

/** read_attachment：列出/读取卡片正文引用的库内附件。name 省略列清单；
 * 命中唯一时图/PDF 以 dataUrl、文本以正文经 ActionResult.attachment 回喂下一轮多模态输入。 */
async function runReadAttachment(app: VaultApi, act: SbAction): Promise<ActionResult> {
  const fail = (message: string): ActionResult => ({ ok: false, action: "read_attachment", kind: "query", message });
  const q = (act.query ?? act.title ?? "").trim();
  if (!q) return fail("缺少 query 参数（卡片标题片段）");
  if (!app.vault.getFiles || !app.vault.readBinary) return fail("此环境不支持读取库内附件");
  const all = await loadCards(app);
  const typedHit = (r: CardRow) => {
    const t = String(r.fm.type ?? "");
    return TYPE_ROOTS[t] !== undefined && r.path.startsWith(TYPE_ROOTS[t] + "/") && !r.path.startsWith("05 Notes/Handbook/");
  };
  const hits = all.filter((r) => r.basename.includes(q) && typedHit(r));
  if (!hits.length) return fail(`未找到匹配「${q}」的卡片`);
  if (hits.length > 1) {
    return fail(`匹配到 ${hits.length} 张（${hits.slice(0, 5).map((r) => r.path).join(" / ")}…），请用更完整的标题`);
  }
  const file = app.vault.getMarkdownFiles().find((f) => f.path === hits[0].path);
  if (!file) return fail(`卡片枚举失败: ${hits[0].path}`);
  const text = await app.vault.read(file);
  const links = [...text.matchAll(/\[\[([^\]|#]+)(?:#[^\]|]*)?(?:\|[^\]]*)?\]\]/g)].map((m) => m[1].trim()).filter(Boolean);
  const allFiles = app.vault.getFiles();
  const cardDir = file.path.includes("/") ? file.path.slice(0, file.path.lastIndexOf("/")) : "";
  const inCardDir = (p: string) => (cardDir ? p.startsWith(cardDir + "/") : !p.includes("/"));
  // 只认非 .md 链接（md 是卡间引用不是附件）；全路径可信；短名/相对链接只认卡片目录内唯一命中，
  // 多命中不猜——防同库他卡同名附件错绑
  const resolve = (link: string): { path: string } | null => {
    if (link.toLowerCase().endsWith(".md")) return null;
    const exact = allFiles.find((f) => f.path === link);
    if (exact) return exact;
    const scoped = allFiles.filter(
      (f) => inCardDir(f.path) && (link.includes("/") ? f.path.endsWith(`/${link}`) : (f.path.split("/").pop() ?? "") === link)
    );
    return scoped.length === 1 ? scoped[0] : null;
  };
  const targets = [...new Map(links.map(resolve).filter((x): x is { path: string } => !!x).map((f) => [f.path, f])).values()];
  if (!targets.length) return { ok: true, action: "read_attachment", kind: "query", message: `${cardLink(file.path)} 正文没有附件链接` };
  const want = String(act.name ?? "").trim();
  const names = targets.map((f) => f.path.split("/").pop() ?? f.path);
  if (!want) {
    return {
      ok: true,
      action: "read_attachment",
      kind: "query",
      message: `${cardLink(file.path)} 的附件（${targets.length} 个，读取某个用 name 指定）:\n${targets.map((f) => `- ${f.path.split("/").pop()}（${f.path}）`).join("\n")}`,
    };
  }
  const cands = targets.filter((f) => (f.path.split("/").pop() ?? "").toLowerCase().includes(want.toLowerCase()));
  if (!cands.length) return fail(`未找到名含「${want}」的附件（已有: ${names.join("、")}）`);
  if (cands.length > 1) return fail(`匹配到 ${cands.length} 个（${cands.map((f) => f.path.split("/").pop()).join(" / ")}），请用更完整的文件名`);
  const tfile = app.vault.getAbstractFileByPath(cands[0].path);
  if (!isFile(tfile)) return fail(`附件枚举失败: ${cands[0].path}`);
  const bytes = new Uint8Array(await app.vault.readBinary(tfile as { path: string }));
  const name = cands[0].path.split("/").pop() ?? cands[0].path;
  const mime = guessMime(name);
  if (mime === "application/octet-stream") return fail(`${name}: 该类型无法读取（支持 图片/PDF/文本类）`);
  if (mime.startsWith("image/") && bytes.length > 4 * 1024 * 1024) return fail(`${name} 超过 4MB，无法读取`);
  if (mime === "application/pdf" && bytes.length > 10 * 1024 * 1024) return fail(`${name} 超过 10MB，无法读取`);
  if ((mime.startsWith("text/") || mime === "image/svg+xml") && bytes.length > 200 * 1024) return fail(`${name} 超过 200KB，无法读取`);
  const isText = mime.startsWith("text/") || mime === "image/svg+xml";
  const attachment: Attachment = isText
    ? { name, mime, kind: "text", text: new TextDecoder().decode(bytes).slice(0, 50_000), bytes: bytes.length, source: "vault" }
    : { name, mime, kind: mime === "application/pdf" ? "pdf" : "image", dataUrl: bytesToDataUrl(bytes, mime), bytes: bytes.length, source: "vault" };
  return {
    ok: true,
    action: "read_attachment",
    kind: "query",
    message: `已读取 ${name}（${humanSize(bytes.length)}，内容随附件通道回喂）`,
    attachment,
  };
}

/** 类型 → 文件名 emoji 前缀（task 无前缀；journal 不支持改名）。 */
const TITLE_PREFIX: Record<string, string> = {
  meeting: "🤝 ",
  goal: "🎯 ",
  area: "📂 ",
  project: "🚀 ",
  habit: "🔄 ",
  contact: "👤 ",
  topic: "📓 ",
  clip: "📎 ",
  inspiration: "💡 ",
  knowledge: "📌 ",
  blog: "✍️ ",
  learning: "📖 ",
  handbook: "📋 ",
};
/** 目录名与标题同名的类型：改名连带目录一起改（_assets 等子内容随前缀整体迁移）。 */
const FOLDER_COUPLED = new Set(["area", "project", "topic", "blog"]);
/** 名称承载字段：area/project/contact 用 name，其余用 title。 */
const NAME_FIELD: Record<string, string> = { area: "name", project: "name", contact: "name" };

/** 新标题清洗：剥用户误带的一个类型 emoji 前缀与 _日期后缀、文件系统非法符号与 wikilink 语法字符，≤80。 */
function sanitizeCardTitle(raw: string, structuredSuffix: boolean): string | null {
  let t = String(raw ?? "");
  t = t.replace(/^\s*\p{Extended_Pictographic}\uFE0F?\s*/u, "");
  // \u5265\u8BEF\u5E26\u7684 _MMDD/_\u65E5\u671F \u540E\u7F00\u4EC5\u9650\u4EFB\u52A1/\u4F1A\u8BAE\uFF08\u7ED3\u6784\u540E\u7F00\uFF09\uFF1B\u5176\u4F59\u7C7B\u578B\u5C3E\u90E8\u6570\u5B57\u53EF\u80FD\u662F\u6807\u9898\u672C\u4F53
  if (structuredSuffix) t = t.replace(/_\d{4}(?:-\d{2}-\d{2})?$/, "");
  t = t.replace(/[\x00-\x1f/<>:"\\|?*#^[\]]/g, "").replace(/\s+/g, " ").trim().replace(/^[.\s]+/, "");
  if (!t || t === "." || t === "..") return null;
  return t.slice(0, 80);
}

/** rename_card：改卡片标题。四点同步——文件名（保留类型前缀与 _MMDD/_日期 后缀）、
 * frontmatter 名称字段（title/name）、H1、全库 wikilink（目标全路径/短名与别名，含 .md 后缀形态）。
 * area/project/topic/blog 目录名与标题同名，连带目录改。journal 标识即日期，不支持。
 * 顺序：先改文件名再清扫链接（此时新 stem 已存在，逐卡校验可过），撞名一律诚实拒绝。 */
async function runRenameCard(app: VaultApi, act: SbAction): Promise<ActionResult> {
  const fail = (message: string): ActionResult => ({ ok: false, action: "rename_card", kind: "write", message });
  const q = (act.query ?? "").trim();
  if (!q) return fail("缺少 query 参数（目标卡片标题片段）");
  const rawTitle = String(act.title ?? "").trim();
  if (!rawTitle) return fail("缺少 title 参数（新标题）");
  if (!app.vault.rename) return fail("此环境不支持重命名");
  const all = await loadCards(app);
  const typedHit = (r: CardRow) => {
    const t = String(r.fm.type ?? "");
    return TYPE_ROOTS[t] !== undefined && r.path.startsWith(TYPE_ROOTS[t] + "/") && !r.path.startsWith("05 Notes/Handbook/");
  };
  const hits = all.filter((r) => r.basename.includes(q) && typedHit(r));
  if (!hits.length) return fail(`未找到匹配「${q}」的卡片`);
  if (hits.length > 1) {
    return fail(`匹配到 ${hits.length} 张（${hits.slice(0, 5).map((r) => r.path).join(" / ")}…），请用更完整的标题`);
  }
  const type = String(hits[0].fm.type ?? "");
  if (type === "journal") return fail("journal 卡的文件名就是日期，不支持改名");
  // note 族的前缀/目录耦合按 subtype 索引（📌/💡/✍️…），其余按 type
  const kind = type === "note" ? String(hits[0].fm.subtype ?? "") : type;
  // 结构后缀（task _MMDD / meeting _日期）才做剥除/保留；其余类型尾部数字是标题本体
  const structured = type === "task" || type === "meeting";
  const newTitle = sanitizeCardTitle(rawTitle, structured);
  if (!newTitle) return fail(`新标题非法: ${rawTitle}`);
  const oldPath = hits[0].path;
  const oldBase = hits[0].basename;
  const nameField = NAME_FIELD[type] ?? "title";
  const oldTitleFm = String(hits[0].fm[nameField] ?? oldBase);
  const prefix = TITLE_PREFIX[kind] ?? "";
  const core = prefix && oldBase.startsWith(prefix) ? oldBase.slice(prefix.length) : oldBase;
  const suffixM = structured ? core.match(/_\d{4}(?:-\d{2}-\d{2})?$/) : null;
  const suffix = suffixM ? suffixM[0] : "";
  const newBase = `${prefix}${newTitle}${suffix}`;
  if (newBase === oldBase && newTitle === oldTitleFm) {
    return { ok: true, action: "rename_card", kind: "write", message: `标题已是「${oldTitleFm}」，无需更改` };
  }
  const dir = oldPath.includes("/") ? oldPath.slice(0, oldPath.lastIndexOf("/")) : "";
  // 撞名检查必须先于一切改名动作（含目录改名）：目录改名后内容 1:1 迁移，旧目录里有目标名即会撞
  if (newBase !== oldBase && app.vault.getAbstractFileByPath(`${dir}/${newBase}.md`)) {
    return fail(`目标文件已存在: ${dir}/${newBase}.md，不覆盖`);
  }
  let liveDir = dir;
  let folderNote = "";
  if (FOLDER_COUPLED.has(kind)) {
    // 目录耦合只在与标题同名的那一层成立：dir 名 ≠ 旧标题（平铺博客/领域直挂等不规范布局）
    // 时绝不动目录——只改卡本身，防整棵 Blog/Areas 目录被搬走（kimi 复审 P1）
    const dirName = dir.includes("/") ? dir.slice(dir.lastIndexOf("/") + 1) : dir;
    if (dirName !== oldTitleFm) {
      folderNote = " · 目录名与标题不一致，未动目录";
    } else {
    const parent = dir.includes("/") ? dir.slice(0, dir.lastIndexOf("/")) : "";
    const newDir = parent ? `${parent}/${newTitle}` : newTitle;
    if (newDir !== dir) {
      if (app.vault.getAbstractFileByPath(newDir)) return fail(`目标目录已存在: ${newDir}，不覆盖`);
      const folder = app.vault.getAbstractFileByPath(dir);
      if (!folder) return fail(`目录枚举失败: ${dir}`);
      await app.vault.rename(folder as { path: string }, newDir);
      folderNote = ` · 目录同步改为 ${newDir}`;
    }
    liveDir = newDir;
    }
  }
  const newPath = `${liveDir}/${newBase}.md`;
  // 必须真 TFile（iPad 端伪造对象必炸，v0.6.7 教训）
  let file = app.vault.getMarkdownFiles().find((f) => f.path === `${liveDir}/${oldBase}.md`);
  if (!file) return fail(`卡片枚举失败: ${liveDir}/${oldBase}.md`);
  if (newPath !== `${liveDir}/${oldBase}.md`) {
    await app.vault.rename(file, newPath); // 同路径（仅 fm 修正）时跳过，防 Obsidian 同名 rename 抛错
  }
  file = app.vault.getMarkdownFiles().find((f) => f.path === newPath);
  if (!file) return fail(`重命名后枚举失败: ${newPath}`);
  // 全库链接清扫：改完文件名后新 stem 已可解析，逐卡校验再写入，失败即中止报告
  const rewrite = (text: string): string => {
    if (!text.includes(oldBase) && !text.includes(oldPath) && !text.includes(`${dir}/`)) return text;
    const oldPathNoMd = oldPath.replace(/\.md$/, "");
    const newPathNoMd = newPath.replace(/\.md$/, "");
    return text.replace(/\[\[([^\]]*)\]\]/g, (tok, inner: string) => {
      const bar = inner.indexOf("|");
      const addrPart = bar >= 0 ? inner.slice(0, bar) : inner;
      const alias = bar >= 0 ? inner.slice(bar + 1) : null;
      const hash = addrPart.indexOf("#");
      const addr = hash >= 0 ? addrPart.slice(0, hash) : addrPart;
      const anchor = hash >= 0 ? addrPart.slice(hash) : "";
      let p = addr;
      // 全路径链接带或不带 .md 都认，输出统一不带（Obsidian 惯例）
      if (addr === oldPath || addr === oldPathNoMd) p = newPathNoMd;
      else if (addr === oldBase || addr === `${oldBase}.md`) p = newBase;
      // 目录连带改名的类型：目录内其他文件（兄弟笔记、_assets 附件）的路径引用同步换前缀
      else if (liveDir !== dir && addr.startsWith(`${dir}/`)) p = `${liveDir}${addr.slice(dir.length)}`;
      let a = alias;
      if (p !== addr) {
        // 别名只随真正命中本卡的链接同步——无关链接恰好撞同显示名不动（kimi 复审）
        if (alias === oldBase) a = newBase;
        else if (alias === oldTitleFm) a = newTitle;
      }
      if (p === addr && a === alias) return tok;
      return `[[${p}${anchor}${a !== null ? `|${a}` : ""}]]`;
    });
  };
  let touched = 0;
  let preexisting = 0;
  for (const f of app.vault.getMarkdownFiles()) {
    const text = await app.vault.read(f);
    const next = rewrite(text);
    if (next === text) continue;
    const errsNew = validateCard(f.path, parseFm(splitFm(next).fm));
    if (errsNew.length) {
      // 预存错误（改前就坏）不阻塞——只有本次改写引入的新错误才中止（kimi 复审）
      const errsOld = validateCard(f.path, parseFm(splitFm(text).fm));
      if (errsNew.some((e) => !errsOld.includes(e))) {
        return fail(`链接同步中止于 ${f.path}（新引入校验失败: ${errsNew.filter((e) => !errsOld.includes(e)).join("；")}）——文件名已改，已同步 ${touched} 张，其余请检查`);
      }
      preexisting++;
    }
    await app.vault.modify(f, next);
    touched++;
  }
  // 名称字段 + H1 同步（H1 恰为旧标题才动；只在首个代码围栏之前找，防误伤代码块内 # 行）
  const text = await app.vault.read(file);
  const { pre, fm, body } = splitFm(text);
  const nextFm = setField(fm, nameField, yamlScalar(newTitle));
  let nextText = pre.join("\n") + "\n" + nextFm.join("") + body;
  const h1 = body.split("```")[0].match(/^# .+$/m);
  if (h1 && h1[0].slice(2).trim() === oldTitleFm) {
    // 函数形式替换：标题含 $&/$' 等模式串时字符串形式会被 replace 解释成注入
    nextText = nextText.replace(/^# .+$/m, () => `# ${newTitle}`);
  }
  const errs = validateCard(newPath, parseFm(splitFm(nextText).fm));
  if (errs.length) {
    const errsOld = validateCard(newPath, parseFm(splitFm(text).fm));
    if (errs.some((e) => !errsOld.includes(e))) {
      return fail(`名称字段写入未执行（新引入校验失败: ${errs.filter((e) => !errsOld.includes(e)).join("；")}）——文件名已改为 ${newBase}，请手动补 ${nameField}`);
    }
  }
  await app.vault.modify(file, nextText);
  return {
    ok: true,
    action: "rename_card",
    kind: "write",
    touchedType: type,
    message: `已重命名: ${oldBase} → ${newBase}${folderNote} · ${nameField} 已同步 · 全库 ${touched} 张卡链接已更新${preexisting ? `（另 ${preexisting} 张预存校验告警，照常同步）` : ""} ${cardLink(newPath)}`,
  };
}

/** 同日注记更新：空输入不清空；replace 用于纠正/完整重写，append 用于追加活动且按内容幂等。 */
export function mergeCheckinNote(current: string, incoming: string, mode: "replace" | "append" = "replace"): { text: string; changed: boolean } {
  const prev = current.trim();
  const next = incoming.replace(/\s+/g, " ").trim().slice(0, 200);
  if (!next || prev === next) return { text: prev, changed: false };
  if (!prev) return { text: next, changed: true };
  if (mode === "replace") return { text: next, changed: true };
  if (prev.includes(next)) return { text: prev, changed: false };
  if (next.includes(prev)) return { text: next, changed: true };
  return { text: `${prev}；${next}`, changed: true };
}

async function runCheckinHabit(app: VaultApi, query: string, note?: string, noteMode?: "replace" | "append"): Promise<ActionResult> {
  if (noteMode !== undefined && noteMode !== "replace" && noteMode !== "append") {
    return { ok: false, action: "checkin_habit", kind: "write", message: `noteMode 非法「${String(noteMode)}」：只支持 replace/append，未写入` };
  }
  const mode = noteMode ?? "replace";
  const hits = app.vault
    .getMarkdownFiles()
    .filter((f) => f.path.startsWith("07 Habits/") && f.basename.includes(query));
  if (hits.length !== 1) {
    return {
      ok: false,
      action: "checkin_habit",
      kind: "write",
      message: hits.length === 0 ? `未找到习惯「${query}」` : `匹配到 ${hits.length} 个习惯，请用完整名称`,
    };
  }
  const file = hits[0];
  const original = await app.vault.read(file);
  const { pre, fm, body } = splitFm(original);
  const parsed = parseFm(fm);
  const today = localNow().date;
  const existing = Array.isArray(parsed.checkins) ? (parsed.checkins as string[]) : [];
  const notes: Record<string, string> =
    parsed.checkin_notes && typeof parsed.checkin_notes === "object" && !Array.isArray(parsed.checkin_notes)
      ? Object.fromEntries(Object.entries(parsed.checkin_notes as Record<string, unknown>).map(([k, v]) => [k, String(v)]))
      : {};
  const cleanNote = typeof note === "string" ? note.replace(/\s+/g, " ").trim().slice(0, 200) : "";
  const evidence = parsed.evidence === true || parsed.evidence === "true"; // parseFm 标量恒为字符串
  const commit = async (lines: string[], message: string): Promise<ActionResult> => {
    const nextText = pre.join("\n") + "\n" + lines.join("") + body;
    const errs = validateCard(file.path, parseFm(splitFm(nextText).fm));
    if (errs.length) return { ok: false, action: "checkin_habit", kind: "write", message: `打卡未写入（校验失败）: ${errs.join("；")}` };
    await app.vault.modify(file, nextText);
    return { ok: true, action: "checkin_habit", kind: "write", message: `${message}: ${cardLink(file.path, withIcon(parsed, file.basename))}` };
  };
  if (existing.includes(today)) {
    const hadNote = Boolean(String(notes[today] ?? "").trim());
    const merged = mergeCheckinNote(String(notes[today] ?? ""), cleanNote, mode);
    if (!merged.changed) {
      const detail = cleanNote ? "打卡与注记均未变更" : "幂等跳过；未提供新注记";
      return { ok: true, action: "checkin_habit", kind: "write", message: `今日已打卡（${detail}）: ${cardLink(file.path, withIcon(parsed, file.basename))}` };
    }
    notes[today] = merged.text;
    const message = hadNote ? (mode === "append" ? "今日已打卡，已合并新注记" : "今日已打卡，已更新注记") : "今日已打卡，已补注记";
    return commit(setCheckinNotes(fm, notes), message);
  }
  let lines = setCheckins(fm, [...existing, today]);
  if (cleanNote) {
    notes[today] = cleanNote;
    lines = setCheckinNotes(lines, notes);
  }
  const tail = cleanNote ? "" : evidence ? "（待补注：再说一次「打卡注记 …」即可补上）" : "";
  return commit(lines, `已打卡 ${today}${tail}`);
}

interface TaskRow {
  path: string;
  basename: string;
  fm: Record<string, unknown>;
}

async function loadTasks(app: VaultApi): Promise<TaskRow[]> {
  const rows: TaskRow[] = [];
  for (const f of app.vault.getMarkdownFiles()) {
    if (!f.path.startsWith("06 Tasks/") || !f.path.endsWith(".md")) continue;
    const text = await app.vault.read(f);
    rows.push({ path: f.path, basename: f.basename, fm: parseFm(splitFm(text).fm) });
  }
  return rows;
}

const isOpen = (r: TaskRow) =>
  ["todo", "in-progress"].includes(String(r.fm.status)) && String(r.fm.archived ?? "") !== "true";

async function runCountTasks(app: VaultApi): Promise<ActionResult> {
  const rows = await loadTasks(app);
  const today = localNow().date;
  let open = 0, overdue = 0, inbox = 0, waiting = 0, done = 0;
  for (const r of rows) {
    if (isOpen(r)) {
      open++;
      const due = effectiveDue(r.fm);
      if (due && due < today) overdue++;
      // 待分诊 = 三关联均为空（与 list_inbox/Home 同口径，v0.10.1 漏网镜像补齐）
      if (!wikilinkStem(r.fm.area) && !wikilinkStem(r.fm.project) && !wikilinkStem(r.fm.topic)) inbox++;
      if (wikilinkStem(r.fm.owner)) waiting++;
    } else if (String(r.fm.status) === "done") {
      done++;
    }
  }
  return {
    ok: true,
    action: "count_tasks",
    kind: "query",
    message: `任务统计：开放 ${open}（逾期 ${overdue}、待分诊 ${inbox}${waiting ? `、等待中 ${waiting}` : ""}）｜已完成 ${done}`,
  };
}

async function runListTasks(app: VaultApi, act: SbAction): Promise<ActionResult> {
  const rows = await loadTasks(app);
  const scope = act.scope ?? "open";
  const filter = (act.filter ?? act.title ?? "").trim();
  const today = localNow().date;
  let picked: TaskRow[];
  if (scope === "open") picked = rows.filter(isOpen);
  else if (scope === "overdue") picked = rows.filter((r) => isOpen(r) && effectiveDue(r.fm) && effectiveDue(r.fm) < today);
  else if (scope === "waiting") picked = rows.filter((r) => isOpen(r) && wikilinkStem(r.fm.owner));
  else if (scope === "done") picked = rows.filter((r) => String(r.fm.status) === "done");
  else picked = rows;
  if (filter) picked = picked.filter((r) => r.basename.includes(filter) || String(r.fm.title ?? "").includes(filter));
  if (!picked.length) {
    return { ok: true, action: "list_tasks", kind: "query", message: `无匹配任务（scope=${scope}${filter ? `，filter=${filter}` : ""}）` };
  }
  const lines = picked.slice(0, 30).map((r) => {
    const due = String(r.fm.due ?? "");
    const eff = effectiveDue(r.fm);
    const own = wikilinkStem(r.fm.owner);
    const flag = eff && eff < today && isOpen(r) ? "⚠️逾期" : due ? `due ${due}` : "";
    // 等待中（GTD waiting-for）：owner 非空即球在他人手里，due = 约定回收日（逾期 = 催办时机）
    const wait = own && isOpen(r) ? `⏳${plainName(own) || own}` : "";
    const marks = [wait, flag].filter(Boolean).join(" · ");
    return `- ${cardLink(r.path, withIcon(r.fm, String(r.fm.title ?? r.basename)))}${marks ? `（${marks}）` : ""}`;
  });
  if (picked.length > 30) lines.push(`…共 ${picked.length} 张`);
  return { ok: true, action: "list_tasks", kind: "query", message: `任务清单（scope=${scope}，共 ${picked.length}）:\n${lines.join("\n")}` };
}

async function runSearchCards(app: VaultApi, act: SbAction): Promise<ActionResult> {
  const q = (act.query ?? act.title ?? "").trim();
  if (!q) return { ok: false, action: "search_cards", kind: "query", message: "缺少 query 参数" };
  const terms = new Set<string>([q]);
  const cjkRuns = q.match(/[一-鿿]{2,}/g) ?? [];
  for (const run of cjkRuns) for (let i = 0; i + 2 <= run.length; i++) terms.add(run.slice(i, i + 2));
  const scored: Array<{ path: string; score: number; icon: string }> = [];
  for (const f of app.vault.getMarkdownFiles()) {
    if (!f.path.endsWith(".md") || f.path.startsWith(".claude")) continue;
    const text = await app.vault.read(f);
    let score = 0;
    if (f.basename.includes(q)) score += 5;
    const head = text.slice(0, 800);
    for (const t of terms) {
      if (head.includes(t)) score += 2;
      else if (text.includes(t)) score += 1;
    }
    if (score > 0) scored.push({ path: f.path, score, icon: text.match(/^icon:\s*(\S+)\s*$/m)?.[1] ?? "" });
  }
  scored.sort((a, b) => b.score - a.score);
  const top = scored.slice(0, 8);
  if (!top.length) return { ok: true, action: "search_cards", kind: "query", message: `未搜到与「${q}」相关的卡片` };
  return {
    ok: true,
    action: "search_cards",
    kind: "query",
    message: `搜索「${q}」命中 ${scored.length} 张，前 ${top.length}：\n${top.map((s) => `- ${cardLink(s.path, s.icon ? `${s.icon} ${s.path.split("/").pop()!.replace(/\.md$/, "")}` : undefined)}`).join("\n")}`,
  };
}

interface CardRow {
  path: string;
  basename: string;
  fm: Record<string, unknown>;
}

/** 全库卡片加载：只收内容目录（TYPE_ROOTS 之下），根文件与 .claude 一律不碰。 */
export async function loadCards(app: VaultApi): Promise<CardRow[]> {
  const roots = Object.values(TYPE_ROOTS);
  const rows: CardRow[] = [];
  for (const f of app.vault.getMarkdownFiles()) {
    if (!f.path.endsWith(".md") || f.path.startsWith(".claude")) continue;
    if (!roots.some((r) => f.path.startsWith(r + "/"))) continue;
    const text = await app.vault.read(f);
    rows.push({ path: f.path, basename: f.basename, fm: parseFm(splitFm(text).fm) });
  }
  return rows;
}

/** due 一律当真：字段有值即真截止（v0.10.5 起 capture 默认播种当日，当天可见/次日未完成即逾期）。返回日期部分（""=未设）。 */
function effectiveDue(fm: Record<string, unknown>): string {
  return String(fm.due ?? "").slice(0, 10);
}

function dueTag(fm: Record<string, unknown>, today: string, open: boolean): string {
  if (!open) return "";
  const due = effectiveDue(fm);
  if (!due) return "";
  if (due < today) return "逾期";
  if (due === today) return "今日到期";
  return "";
}

async function runTodayBrief(app: VaultApi): Promise<ActionResult> {
  const rows = await loadCards(app);
  const today = localNow().date;
  const tasks: Array<[string, string, string, string]> = [];
  let doneToday = 0;
  let focusToday = 0;
  let openNow = 0;
  const meetings: string[] = [];
  const habits: string[] = [];
  for (const r of rows) {
    const t = String(r.fm.type ?? "");
    const open = isOpen({ path: r.path, basename: r.basename, fm: r.fm });
    if (t === "task") {
      const tag = dueTag(r.fm, today, open);
      if (tag) tasks.push([String(r.fm.due), r.path, withIcon(r.fm, String(r.fm.title ?? r.basename)), tag]);
      if (String(r.fm.status) === "done" && String(r.fm.completedAt ?? "").startsWith(today)) doneToday++;
      for (const e of (Array.isArray(r.fm.sessions) ? (r.fm.sessions as unknown[]) : []).map(String)) {
        if (SESSION_RE.test(e) && e.slice(0, 10) === today) focusToday += sessionMinutes(e);
      }
      // 进行中未结算段：按当下时刻折算，不写回卡片（结算仍以离开 in-progress 为准）
      const as = String(r.fm.activeSince ?? "");
      if (String(r.fm.status) === "in-progress" && validStamp(as)) {
        const mins = Math.min(Math.round((Date.now() - stampMs(as)) / 60000), 24 * 60);
        if (mins > 0 && as.slice(0, 10) === today) openNow += mins;
      }
    } else if (t === "meeting" && String(r.fm.date ?? "") === today && String(r.fm.status) === "scheduled") {
      meetings.push(`${String(r.fm.time ?? "")} ${cardLink(r.path, withIcon(r.fm, String(r.fm.title ?? r.basename)))}`.trim());
    } else if (t === "habit" && String(r.fm.archived ?? "") !== "true") {
      const cis = Array.isArray(r.fm.checkins) ? (r.fm.checkins as string[]) : [];
      habits.push(`${cis.includes(today) ? "✅" : "⬜"} ${cardLink(r.path, withIcon(r.fm, String(r.fm.title ?? r.basename)))}`);
    }
  }
  tasks.sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
  const cap = (lines: string[], total: number) => {
    const out = lines.slice(0, 15);
    if (total > 15) out.push(`…共 ${total} 条`);
    return out;
  };
  const out = [`## ${today} 简报`, "### 任务"];
  const taskLines = tasks.map(([due, path, name, tag]) => `- [${tag}] ${cardLink(path, name)}（due ${due}）`);
  out.push(...(taskLines.length ? cap(taskLines, tasks.length) : ["- 无到期/逾期"]));
  if (doneToday || focusToday || openNow) {
    out.push(
      `（今日已完成 ${doneToday} 项${focusToday || openNow ? ` · 投入 ${fmtDur(focusToday)}${openNow ? `（另有进行中 ${fmtDur(openNow)} 未结算）` : ""}` : ""}）`,
    );
  }
  out.push("### 会议");
  out.push(...(meetings.length ? cap(meetings.map((m) => `- ${m}`), meetings.length) : ["- 无"]));
  out.push("### 习惯");
  out.push(...(habits.length ? cap(habits.map((h) => `- ${h}`), habits.length) : ["- 无"]));
  return { ok: true, action: "today_brief", kind: "query", message: out.join("\n") };
}

async function runListInbox(app: VaultApi): Promise<ActionResult> {
  const rows = await loadCards(app);
  const today = localNow().date;
  const picked: CardRow[] = [];
  for (const r of rows) {
    const t = String(r.fm.type ?? "");
    const noArea = !wikilinkStem(r.fm.area);
    const noProject = !wikilinkStem(r.fm.project);
    const noTopic = !wikilinkStem(r.fm.topic);
    if (t === "task" && isOpen(r) && noArea && noProject && noTopic) picked.push(r);
    else if (t === "meeting" && noArea && noProject && noTopic && String(r.fm.status) !== "cancelled") picked.push(r);
    else if (t === "note" && noArea && (String(r.fm.status) === "inbox" || r.path.startsWith("05 Notes/Inspiration")))
      picked.push(r);
  }
  if (!picked.length) {
    return { ok: true, action: "list_inbox", kind: "query", message: "待分诊清单为空——所有扫描面（开放任务/会议/收件笔记/灵感）均有归属或已处理" };
  }
  const lines = picked.slice(0, 30).map((r) => {
    const eff = effectiveDue(r.fm);
    return `- ${cardLink(r.path, withIcon(r.fm, String(r.fm.title ?? r.basename)))}${eff && eff < today ? "（⚠️逾期）" : ""}`;
  });
  if (picked.length > 30) lines.push(`…共 ${picked.length} 张`);
  return {
    ok: true,
    action: "list_inbox",
    kind: "query",
    message: `待分诊（无 area/project/topic 关联的开放任务/未取消会议卡 + inbox 状态与灵感区无归属笔记，共 ${picked.length} 张）:\n${lines.join("\n")}`,
  };
}

/** 周期参数解析：range day|week|month（默认 week），offset 0–11（默认 0 本期；day 0=今天、1=昨天）。 */
function parsePeriod(act: SbAction): { range: PeriodRange; offset: number } | { err: string } {
  const range = String(act.range ?? "week").trim().toLowerCase();
  if (range !== "day" && range !== "week" && range !== "month") return { err: "range 须为 day、week 或 month" };
  const n = Number(act.offset ?? 0);
  const offset = Number.isFinite(n) ? Math.max(0, Math.min(11, Math.floor(n))) : 0;
  return { range, offset };
}

async function runPeriodBrief(app: VaultApi, act: SbAction): Promise<ActionResult> {
  const p = parsePeriod(act);
  if ("err" in p) return { ok: false, action: "period_brief", kind: "query", message: p.err };
  const win = periodWindow(p.range, p.offset, localNow().date);
  const rows = await loadCards(app);
  const data = collectPeriodData(rows, win);
  return { ok: true, action: "period_brief", kind: "query", message: renderPeriodBrief(win, data) };
}

/** 生成日记/周报/月报卡：数据由执行器从库内聚合（不信模型转述），模型只贡献 insights 文本；
 * 路径确定性 → 已存在即幂等跳过（要重生成先删卡；日记卡已存在同样不覆盖手写内容）。 */
async function runCreateReport(app: VaultApi, act: SbAction): Promise<ActionResult> {
  const p = parsePeriod(act);
  if ("err" in p) return { ok: false, action: "create_report", kind: "write", message: p.err };
  const win = periodWindow(p.range, p.offset, localNow().date);
  const path = reportFileName(win);
  const link = cardLink(path, `${win.range === "day" ? "📅" : "📊"} ${win.title}`);
  if (isFile(app.vault.getAbstractFileByPath(path))) {
    return { ok: true, action: "create_report", kind: "write", message: `${win.title}已存在（幂等跳过）: ${link}\n要重新生成请先删除该卡再发一次` };
  }
  const rows = await loadCards(app);
  const data = collectPeriodData(rows, win);
  if (periodDataEmpty(data, p.range)) {
    return { ok: false, action: "create_report", kind: "write", message: `${win.title}：窗口（${win.from} ~ ${win.to}）内无任务/会议/打卡/笔记/投入记录，不生成空报告` };
  }
  const insights = String(act.insights ?? "")
    .split(/\r?\n/)
    .map((s) => s.replace(/[[\]#]/g, " ").replace(/```/g, "").replace(/^[-•*]\s*/, "").replace(/\s+/g, " ").trim().slice(0, 80))
    .filter(Boolean)
    .slice(0, 3);
  const { date } = localNow();
  const markdown = win.range === "day"
    ? renderDailyJournal(win, data, insights, date)
    : renderReportMarkdown(win, data, insights, date);
  const errs = validateReportCard(path, markdown);
  if (errs.length) {
    return { ok: false, action: "create_report", kind: "write", message: `创建未执行（校验失败）: ${errs.join("；")}` };
  }
  await ensureDir(app, path);
  await app.vault.create(path, markdown);
  const parts = [`完成 ${data.tasksDone.length}`, `新增 ${data.tasksCreated.length}`, `会议 ${data.meetings.length}`];
  if (data.knowledge.length) parts.push(`知识 ${data.knowledge.length}`);
  return {
    ok: true,
    action: "create_report",
    kind: "write",
    message: `已生成: ${link}\n${parts.join(" · ")}${insights.length ? ` · 洞察 ${insights.length} 条` : "（无洞察段）"}`,
  };
}

type EnrichFieldKind = "cardlink" | "url" | "text" | "date" | "progress" | "bool" | "enum";
const TYPE_FIELD_SPECS: Record<string, Record<string, EnrichFieldKind>> = {
  task: { source: "cardlink" }, meeting: {}, goal: { progress: "progress", deadline: "date" },
  project: { progress: "progress", deadline: "date" }, topic: { progress: "progress" },
  habit: { frequency: "enum", note: "text", evidence: "bool" }, contact: { role: "text", org: "text" },
  area: { description: "text" }, journal: {},
};
const NOTE_FIELD_SPECS: Record<string, Record<string, EnrichFieldKind>> = {
  clip: { source: "url" }, learning: { source: "text", author: "text" }, knowledge: { source: "cardlink" },
  blog: { url: "url" }, inspiration: {}, handbook: {},
};
const singleLine = (v: unknown): string => String(v ?? "").replace(/[\r\n]+/g, " ").trim();

async function runEnrichCard(app: VaultApi, act: SbAction, exactPath?: string): Promise<ActionResult> {
  const q = (act.query ?? act.title ?? "").trim();
  if (!q) return { ok: false, action: "enrich_card", kind: "write", message: "缺少 query 参数（卡片标题片段）" };
  const raw = act as unknown as Record<string, unknown>;
  if (raw.name !== undefined) return { ok: false, action: "enrich_card", kind: "write", message: "改名请用 rename_card（name/title 不在 enrich_card 范围）" };
  if (raw.date !== undefined) return { ok: false, action: "enrich_card", kind: "write", message: "date 涉及会议卡路径迁移，暂不支持 enrich_card 修改；时刻请用 time 字段" };
  for (const field of ["type", "subtype", "createdAt", "updatedAt", "completedAt", "pausedAt", "activeSince", "sessions", "checkins", "checkin_notes"]) {
    if (raw[field] !== undefined) return { ok: false, action: "enrich_card", kind: "write", message: `enrich_card 禁止写入 ${field}（系统管理字段，由动作语义维护）` };
  }
  const allowedFields = new Set(["action", "query", "title", "area", "project", "goal", "topic", "priority", "tags", "icon", "status", "time", "due", "owner", "collaborators", "source", "progress", "deadline", "frequency", "note", "evidence", "daily_checklist", "role", "org", "url", "author", "description", "force", "replace", "attendees"]);
  const unknown = Object.keys(raw).filter((k) => raw[k] !== undefined && !allowedFields.has(k));
  if (unknown.length) return { ok: false, action: "enrich_card", kind: "write", message: `不支持的属性: ${unknown.join("、")}` };
  for (const field of ["tags", "collaborators", "attendees", "daily_checklist"]) {
    if (raw[field] !== undefined && !Array.isArray(raw[field])) return { ok: false, action: "enrich_card", kind: "write", message: `${field} 须为数组` };
  }
  const all = await loadCards(app);
  // 命中面：内容目录下、frontmatter 有合法 type 且路径归属一致；AI 手册和记忆卡走专用动作。
  const typedHit = (r: CardRow) => {
    const t = String(r.fm.type ?? "");
    const protectedHandbook = r.path.startsWith("05 Notes/Handbook/") && /^📋\s*(?:记忆-|AI 操作手册$)/.test(r.basename);
    return TYPE_ROOTS[t] !== undefined && r.path.startsWith(TYPE_ROOTS[t] + "/") && !protectedHandbook;
  };
  const hits = all.filter((r) => (exactPath ? r.path === exactPath : r.basename.includes(q)) && typedHit(r));
  if (hits.length === 0) {
    return { ok: false, action: "enrich_card", kind: "write", message: `未找到匹配「${q}」的卡片` };
  }
  if (hits.length > 1) {
    const names = hits.slice(0, 5).map((r) => r.path).join(" / ");
    return { ok: false, action: "enrich_card", kind: "write", message: `匹配到 ${hits.length} 张（${names}…），请用更完整的标题` };
  }
  // 必须传 getMarkdownFiles 返回的真 TFile：伪造 {path} 在 iPad 端会触发 Obsidian 内部
  // metadataCache 链路抛 e.cache is not a function（桌面端容忍，故仅移动端炸）
  const file = app.vault.getMarkdownFiles().find((f) => f.path === hits[0].path)!;

  // 受控词表：area/project/goal/topic 只能引用现有活跃对应类型卡片（stem 匹配），杜绝编造
  const vocabOf = (t: string) => liveVocab(all, t).map((r) => r.basename);
  const areas = vocabOf("area");
  const projects = vocabOf("project");
  const goals = vocabOf("goal");
  const topics = vocabOf("topic");
  const resolve = (raw: string, vocab: string[]): string | null => {
    const stem = wikilinkStem(raw);
    const exact = vocab.filter((v) => v === stem);
    if (exact.length) return exact.length === 1 ? exact[0] : null;
    const plain = vocab.filter((v) => plainName(v) === plainName(stem));
    return plain.length === 1 ? plain[0] : null;
  };
  // 拒绝时区分「不存在」与「已归档」——归档卡不在词表里，但模型该知道卡在、只是不可引用
  const archivedNote = (t: string, raw: string): string =>
    all.some((r) => String(r.fm.type) === t && r.basename === wikilinkStem(raw) && String(r.fm.archived ?? "") === "true")
      ? "（该卡已归档，不可引用）"
      : "";
  const planned: Array<{ field: string; stem: string; value: string; link?: boolean; text?: boolean }> = [];
  if (act.area !== undefined) {
    const stem = resolve(act.area, areas);
    if (!stem) {
      return { ok: false, action: "enrich_card", kind: "write", message: `area「${act.area}」不在受控词表${archivedNote("area", act.area)}。现有领域（前 ${areas.length} 个）: ${areas.slice(0, 10).join("、")}${areas.length > 10 ? "…" : ""}` };
    }
    planned.push({ field: "area", stem, value: `[[${stem}]]`, link: true });
  }
  if (act.project !== undefined) {
    const stem = resolve(act.project, projects);
    if (!stem) {
      return { ok: false, action: "enrich_card", kind: "write", message: `project「${act.project}」不在受控词表${archivedNote("project", act.project)}。现有项目（前 ${projects.length} 个）: ${projects.slice(0, 10).join("、")}${projects.length > 10 ? "…" : ""}` };
    }
    planned.push({ field: "project", stem, value: `[[${stem}]]`, link: true });
  }
  if (act.goal !== undefined) {
    const stem = resolve(act.goal, goals);
    if (!stem) {
      return { ok: false, action: "enrich_card", kind: "write", message: `goal「${act.goal}」不在受控词表${archivedNote("goal", act.goal)}。现有目标（前 ${goals.length} 个）: ${goals.slice(0, 10).join("、")}${goals.length > 10 ? "…" : ""}` };
    }
    planned.push({ field: "goal", stem, value: `[[${stem}]]`, link: true });
  }
  if (act.topic !== undefined) {
    const stem = resolve(act.topic, topics);
    if (!stem) {
      return { ok: false, action: "enrich_card", kind: "write", message: `topic「${act.topic}」不在受控词表${archivedNote("topic", act.topic)}。现有主题（前 ${topics.length} 个）: ${topics.slice(0, 10).join("、")}${topics.length > 10 ? "…" : ""}` };
    }
    planned.push({ field: "topic", stem, value: `[[${stem}]]`, link: true });
  }

  const original = await app.vault.read(file);
  const { pre, fm, body } = splitFm(original);
  const parsed = parseFm(fm);
  const type = String(parsed.type ?? "");
  if (act.priority !== undefined) {
    const allowed = ENUMS[type]?.priority;
    if (!allowed) {
      return { ok: false, action: "enrich_card", kind: "write", message: `type=${type || "未知"} 的卡片不支持 priority 字段` };
    }
    if (!allowed.includes(act.priority)) {
      return { ok: false, action: "enrich_card", kind: "write", message: `priority=${act.priority} 不在枚举 ${allowed.join("/")}` };
    }
    planned.push({ field: "priority", stem: act.priority, value: act.priority });
  }
  if (act.icon !== undefined && act.icon !== "") {
    if (!validIcon(act.icon)) {
      return { ok: false, action: "enrich_card", kind: "write", message: `icon「${act.icon}」应为单个内容相关 emoji（勿用文字/类型标记 📂🚀🎯📓💡📌📎）` };
    }
    planned.push({ field: "icon", stem: act.icon, value: act.icon });
  }
  // 属性值更新（v0.8.2）：status 按类型/子类型枚举校验；time 仅会议、due 仅任务，格式先行拒绝
  if (act.status !== undefined) {
    const st = String(act.status).trim();
    const subtype = String(parsed.subtype ?? "");
    const allowed = ENUMS[type]?.status ?? SUBTYPE_ENUMS[subtype]?.status;
    if (!st || !allowed) {
      return { ok: false, action: "enrich_card", kind: "write", message: `type=${type || "未知"}${subtype ? "/" + subtype : ""} 的卡片不支持 status 字段` };
    }
    if (!allowed.includes(st)) {
      return { ok: false, action: "enrich_card", kind: "write", message: `status=${st} 不在枚举 ${allowed.join("/")}` };
    }
    planned.push({ field: "status", stem: st, value: st });
  }
  if (act.time !== undefined) {
    const tv = String(act.time).trim();
    if (type !== "meeting") {
      return { ok: false, action: "enrich_card", kind: "write", message: `time 字段仅会议卡支持（当前 type=${type || "未知"}）` };
    }
    if (!TIME_RE.test(tv)) {
      return { ok: false, action: "enrich_card", kind: "write", message: "time 须为 HH:MM 或 HH:MM-HH:MM" };
    }
    planned.push({ field: "time", stem: tv, value: tv });
  }
  if (act.due !== undefined) {
    const dv = String(act.due).trim();
    if (type !== "task") {
      return { ok: false, action: "enrich_card", kind: "write", message: `due 字段仅任务卡支持（当前 type=${type || "未知"}）；目标卡用 deadline` };
    }
    if (!validDue(dv)) {
      return { ok: false, action: "enrich_card", kind: "write", message: "due 须为 YYYY-MM-DD（可选 HH:MM，如 2026-11-20 17:00）" };
    }
    planned.push({ field: "due", stem: dv, value: dv });
  }
  if (act.owner !== undefined) {
    if (type !== "task") {
      return { ok: false, action: "enrich_card", kind: "write", message: `owner 字段仅任务卡支持（当前 type=${type || "未知"}）` };
    }
    const contacts = vocabOf("contact");
    const plain = plainName(wikilinkStem(String(act.owner)));
    const hits = contacts.filter((c) => plainName(c) === plain);
    if (hits.length !== 1) {
      return { ok: false, action: "enrich_card", kind: "write", message: `owner「${act.owner}」不在受控词表。现有联系人（前 ${contacts.length} 个）: ${contacts.slice(0, 10).join("、")}${contacts.length > 10 ? "…" : ""}` };
    }
    planned.push({ field: "owner", stem: hits[0], value: `[[${hits[0]}]]`, link: true });
  }

  // v0.10.6 类型专属属性：执行器按真实 type/subtype 决定字段与值域，不靠模型自律。
  const subtype = String(parsed.subtype ?? "");
  const specs = type === "note" ? NOTE_FIELD_SPECS[subtype] : TYPE_FIELD_SPECS[type];
  const scalarInputs: Array<[string, unknown]> = [
    ["source", act.source], ["progress", act.progress], ["deadline", act.deadline], ["frequency", act.frequency],
    ["note", act.note], ["evidence", act.evidence], ["role", act.role], ["org", act.org], ["url", act.url],
    ["author", act.author], ["description", act.description],
  ];
  for (const [field, input] of scalarInputs) {
    if (input === undefined) continue;
    const kind = specs?.[field];
    if (!kind) {
      const supported = Object.keys(specs ?? {});
      return { ok: false, action: "enrich_card", kind: "write", message: `type=${type === "note" ? `note/${subtype || "未知子类型"}` : type || "未知"} 的卡片不支持 ${field} 字段${supported.length ? `（支持: ${supported.join("/")}）` : ""}` };
    }
    if (kind === "cardlink") {
      const stem = wikilinkStem(String(input));
      const matches = all.filter((r) => r.basename === stem);
      if (!matches.length) return { ok: false, action: "enrich_card", kind: "write", message: `${field}「${input}」未命中库内卡片（源材料须为已存在且唯一的卡链接）` };
      if (matches.length > 1) return { ok: false, action: "enrich_card", kind: "write", message: `${field}「${stem}」同名 ${matches.length} 张，无法唯一解析` };
      planned.push({ field, stem, value: `[[${stem}]]`, link: true });
    } else if (kind === "url") {
      const value = String(input).replace(/[\r\n]+/g, "").trim();
      if (!value || !/^https?:\/\/\S+$/.test(value)) return { ok: false, action: "enrich_card", kind: "write", message: `${field} 须为 http(s) URL（如 https://example.com/a）` };
      planned.push({ field, stem: value, value, text: true });
    } else if (kind === "text") {
      const value = singleLine(input);
      if (!value) return { ok: false, action: "enrich_card", kind: "write", message: `${field} 值不能为空` };
      planned.push({ field, stem: value, value, text: true });
    } else if (kind === "date") {
      const value = String(input).trim();
      if (!validDate(value)) return { ok: false, action: "enrich_card", kind: "write", message: `${field} 须为真实存在的 YYYY-MM-DD 日期` };
      planned.push({ field, stem: value, value });
    } else if (kind === "progress") {
      const value = typeof input === "number" ? input : typeof input === "string" && input.trim() ? Number(input.trim()) : NaN;
      if (!Number.isInteger(value) || value < 0 || value > 100) return { ok: false, action: "enrich_card", kind: "write", message: `${field} 须为 0–100 的整数` };
      planned.push({ field, stem: String(value), value: String(value) });
    } else if (kind === "bool") {
      if (input !== true && input !== false && String(input) !== "true" && String(input) !== "false") return { ok: false, action: "enrich_card", kind: "write", message: `${field} 须为布尔值（true/false）` };
      const value = input === true || input === "true" ? "true" : "false";
      planned.push({ field, stem: value, value });
    } else if (kind === "enum") {
      const allowed = ENUMS[type]?.[field] ?? [];
      const value = String(input).trim();
      if (!allowed.includes(value)) return { ok: false, action: "enrich_card", kind: "write", message: `${field}=${value} 不在枚举 ${allowed.join("/")}` };
      planned.push({ field, stem: value, value });
    }
  }

  const force = act.force === true;
  const changes: string[] = [];
  const skipped: string[] = [];
  let lines = fm;
  for (const { field, stem, value, link, text } of planned) {
    const cur = link ? wikilinkStem(parsed[field]) : String(parsed[field] ?? "").trim();
    if (cur === stem) continue;
    if (cur && !force) {
      skipped.push(`${field}=${cur} 已有值，保留（未要求覆盖）`);
      continue;
    }
    lines = setField(lines, field, text ? JSON.stringify(value) : yamlScalar(value));
    changes.push(`${field}: ${cur || "∅"} → ${value}`);
  }
  // 任务状态语义联动：status 实际变更时——done 自动补 completedAt（契约必填，精确到分钟），
  // 离开 done 清除；paused 自动记 pausedAt（搁置时长），恢复清除；
  // in-progress 盖 activeSince（当前工作段起点），离开 in-progress 结算成 sessions 条目（<1 分钟丢弃）
  if (type === "task" && changes.some((c) => c.startsWith("status: "))) {
    const newStatus = planned.find((p) => p.field === "status")?.stem ?? "";
    const { date, time } = localNow();
    const doneAt = String(parsed.completedAt ?? "");
    const pausedAt = String(parsed.pausedAt ?? "");
    if (newStatus === "done" && !doneAt) {
      lines = setField(lines, "completedAt", yamlScalar(`${date} ${time}`));
      changes.push(`completedAt: ∅ → ${date} ${time}（status=done 自动补）`);
    } else if (newStatus !== "done" && doneAt) {
      lines = lines.filter((l) => !l.startsWith("completedAt:"));
      changes.push(`completedAt: ${doneAt} → ∅（任务重新打开）`);
    }
    if (newStatus === "paused" && !pausedAt) {
      lines = setField(lines, "pausedAt", date);
      changes.push(`pausedAt: ∅ → ${date}（status=paused 自动补）`);
    } else if (newStatus !== "paused" && pausedAt) {
      lines = lines.filter((l) => !l.startsWith("pausedAt:"));
      changes.push(`pausedAt: ${pausedAt} → ∅（任务恢复）`);
    }
    const activeSince = String(parsed.activeSince ?? "");
    if (newStatus === "in-progress" && !activeSince) {
      lines = setField(lines, "activeSince", yamlScalar(`${date} ${time}`));
      changes.push(`activeSince: ∅ → ${date} ${time}（开始投入）`);
    } else if (newStatus !== "in-progress" && activeSince) {
      const end = `${date} ${time}`;
      if (validStamp(activeSince) && end > activeSince) {
        const entry = `${activeSince} ~ ${end}`;
        lines = appendSession(lines, entry);
        changes.push(`sessions: += ${entry}（${sessionMinutes(entry)} 分钟）`);
        changes.push(`activeSince: ${activeSince} → ∅（投入结算）`);
      } else {
        changes.push(`activeSince: ${activeSince} → ∅（${validStamp(activeSince) ? "时段不足一分钟，未记 session" : "值非法，已清除"}）`);
      }
      lines = clearField(lines, "activeSince");
    }
  }
  let tagsChanged = false;
  if (Array.isArray(act.tags) && act.tags.length) {
    const cur = Array.isArray(parsed.tags)
      ? (parsed.tags as string[])
      : parsed.tags
        ? [String(parsed.tags)]
        : [];
    const merged = [...new Set([...cur, ...act.tags.map((t) => String(t).toLowerCase())])].filter(Boolean);
    if (merged.length !== cur.length || merged.some((t, i) => t !== cur[i])) {
      lines = setTags(lines, merged);
      changes.push(`tags: ${cur.join(",")} → ${merged.join(",")}`);
      tagsChanged = true;
    }
  }
  // 参与人/参会人/习惯清单：默认合并去重；只有显式 replace:true 才允许替换（含清空）。
  if (Array.isArray(act.collaborators) && (act.collaborators.length || act.replace === true)) {
    if (type !== "task") {
      return { ok: false, action: "enrich_card", kind: "write", message: `collaborators 字段仅任务卡支持（当前 type=${type || "未知"}）` };
    }
    const cur = Array.isArray(parsed.collaborators)
      ? (parsed.collaborators as string[]).map(String)
      : parsed.collaborators
        ? [String(parsed.collaborators)]
        : [];
    const incoming = act.collaborators.map((c) => singleLine(wikilinkStem(String(c)))).filter(Boolean);
    const merged = [...new Set(act.replace === true ? incoming : [...cur, ...incoming])];
    if (merged.length !== cur.length || merged.some((c, i) => c !== cur[i])) {
      lines = setStringList(lines, "collaborators", merged);
      changes.push(`collaborators: ${cur.join(",")} → ${merged.join(",")}`);
      tagsChanged = true;
    }
  }
  const typedLists: Array<[string, "meeting" | "habit", string[]]> = [];
  if (Array.isArray(act.attendees) && (act.attendees.length || act.replace === true)) typedLists.push(["attendees", "meeting", act.attendees.map(String)]);
  if (Array.isArray(act.daily_checklist) && (act.daily_checklist.length || act.replace === true)) typedLists.push(["daily_checklist", "habit", act.daily_checklist.map(String)]);
  for (const [field, expectedType, incomingRaw] of typedLists) {
    if (type !== expectedType) return { ok: false, action: "enrich_card", kind: "write", message: `${field} 字段仅${expectedType === "meeting" ? "会议" : "习惯"}卡支持（当前 type=${type || "未知"}）` };
    const cur = Array.isArray(parsed[field]) ? (parsed[field] as unknown[]).map(String) : parsed[field] ? [String(parsed[field])] : [];
    const incoming = incomingRaw.map(singleLine).filter(Boolean);
    const merged = [...new Set(act.replace === true ? incoming : [...cur, ...incoming])];
    if (merged.length !== cur.length || merged.some((v, i) => v !== cur[i])) {
      lines = setStringList(lines, field, merged);
      changes.push(`${field}: ${cur.join(",")} → ${merged.join(",")}`);
      tagsChanged = true;
    }
  }
  if (!changes.length && !tagsChanged) {
    const report = [`enrich: ${cardLink(file.path)}`, ...(skipped.length ? skipped.map((s) => `  跳过 ${s}`) : ["  字段已是目标值"]), "无变更"];
    return { ok: true, action: "enrich_card", kind: "write", touchedType: String(parsed.type), message: report.join("\n") };
  }

  const nextText = pre.join("\n") + "\n" + lines.join("") + body;
  const errs = validateCard(file.path, parseFm(splitFm(nextText).fm));
  if (errs.length) {
    return { ok: false, action: "enrich_card", kind: "write", message: `写入未执行（校验失败）: ${errs.join("；")}` };
  }
  await app.vault.modify(file, nextText);
  const report = [`enrich: ${cardLink(file.path)}`, ...changes.map((c) => `  ${c}`), ...skipped.map((s) => `  跳过 ${s}`), "已写入并通过校验"];
  return { ok: true, action: "enrich_card", kind: "write", touchedType: String(parsed.type), message: report.join("\n") };
}

// ── 记忆层（v0.10.0）：全局 + 类型两层记忆卡（05 Notes/Handbook/📋 记忆-<标签>.md，惰性建卡）──
// remember/read_memory 动作与沉淀循环挖矿共用写入器；chat 层按动作涉及类型回喂注入。

/** 记忆类型：英文 type key → 中文标签（参数两者皆收，文件名用标签）。 */
const MEMORY_LABELS: Record<string, string> = {
  全局: "全局",
  task: "任务",
  meeting: "会议",
  habit: "习惯",
  goal: "目标",
  area: "领域",
  project: "项目",
  contact: "联系人",
  journal: "日记",
  topic: "主题",
};
const MEMORY_GLOBAL_CAP = 50;
const MEMORY_TYPE_CAP = 30;
const MEMORY_ENTRY_MAX = 120;

export function memoryCardPath(label: string): string {
  return `05 Notes/Handbook/📋 记忆-${label}.md`;
}

/** 归一记忆类型参数（空→全局；非法→null）。 */
export function memoryLabelOf(raw: unknown): string | null {
  const t = String(raw ?? "").trim();
  if (!t) return "全局";
  if (MEMORY_LABELS[t]) return MEMORY_LABELS[t];
  const hit = Object.entries(MEMORY_LABELS).find(([, v]) => v === t);
  return hit ? hit[1] : null;
}

const memoryCap = (label: string): number => (label === "全局" ? MEMORY_GLOBAL_CAP : MEMORY_TYPE_CAP);

/** 解析记忆卡「## 条目」节的条目行（剥 `- ` 前缀）。 */
export function parseMemoryEntries(text: string): string[] {
  const { body } = splitFm(text);
  const m = body.match(/^## 条目\s*$/m);
  if (!m || m.index === undefined) return [];
  const rest = body.slice(m.index + m[0].length);
  const next = rest.match(/^## /m);
  const sec = next && next.index !== undefined ? rest.slice(0, next.index) : rest;
  return sec
    .split("\n")
    .map((l) => l.trim())
    .filter((l) => l.startsWith("- "))
    .map((l) => l.slice(2))
    .filter(Boolean);
}

/** 重写正文中的「## 条目」节（无则尾部新建）；保留其余正文。 */
function rewriteMemoryBody(body: string, entries: string[]): string {
  const section = `## 条目\n\n${entries.map((e) => `- ${e}`).join("\n")}\n`;
  const m = body.match(/^## 条目\s*$/m);
  if (!m || m.index === undefined) return `${body.replace(/\s+$/, "")}\n\n${section}`;
  const head = body.slice(0, m.index);
  const rest = body.slice(m.index + m[0].length);
  const next = rest.match(/^## /m);
  const tail = next && next.index !== undefined ? rest.slice(next.index) : "";
  return `${head}${section}${tail}`;
}

function memoryCardMarkdown(label: string, entries: string[]): string {
  return [
    "---",
    "type: note",
    "subtype: handbook",
    `title: 记忆-${label}`,
    "status: active",
    "---",
    "",
    `# 记忆-${label}`,
    "",
    "## 条目",
    "",
    ...entries.map((e) => `- ${e}`),
    "",
  ].join("\n");
}

export interface MemoryWriteOutcome {
  added: number;
  skipped: number;
  rejected: string[];
}

/**
 * 追加记忆条目（remember 动作与沉淀挖矿共用）：按内容后缀查重幂等、上限拦截、
 * 建卡惰性、写前契约校验（预存错误容忍，只拦新错误）。
 */
export async function appendMemoryEntries(
  app: VaultApi,
  items: Array<{ label: string; content: string }>,
  date: string,
): Promise<MemoryWriteOutcome> {
  const out: MemoryWriteOutcome = { added: 0, skipped: 0, rejected: [] };
  const byLabel = new Map<string, string[]>();
  for (const item of items) {
    const label = memoryLabelOf(item.label);
    const content = String(item.content ?? "")
      .replace(/\s+/g, " ")
      .replace(/^-\s*/, "")
      .trim()
      .slice(0, MEMORY_ENTRY_MAX);
    if (!label) {
      out.rejected.push(`记忆类型无效: ${item.label}`);
      continue;
    }
    if (!content) continue;
    if (!byLabel.has(label)) byLabel.set(label, []);
    byLabel.get(label)!.push(content);
  }
  for (const [label, contents] of byLabel) {
    const cap = memoryCap(label);
    const path = memoryCardPath(label);
    const file = app.vault.getAbstractFileByPath(path);
    const text = file ? await app.vault.read(file as { path: string }) : "";
    const entries = file && text ? parseMemoryEntries(text) : [];
    const add: string[] = [];
    for (const c of contents) {
      if (entries.some((e) => e === c || e.endsWith(` ${c}`)) || add.some((a) => a === c || a.endsWith(` ${c}`))) {
        out.skipped++;
        continue;
      }
      if (entries.length + add.length >= cap) {
        out.rejected.push(`${label}记忆已满（${cap}/${cap}），先 read_memory 再 mode:"rewrite" 整理合并`);
        continue;
      }
      add.push(`${date} ${c}`);
    }
    if (!add.length) continue;
    if (!file) {
      const markdown = memoryCardMarkdown(label, [...entries, ...add]);
      const errs = validateCard(path, parseFm(splitFm(markdown).fm));
      if (errs.length) {
        out.rejected.push(`${label}记忆建卡校验失败: ${errs.join("；")}`);
        continue;
      }
      await ensureDir(app, path);
      await app.vault.create(path, markdown);
    } else {
      const { fm, body } = splitFm(text);
      if (!fm.length) {
        out.rejected.push(`${label}记忆卡缺少 frontmatter，拒绝改写（请手动修复后重试）`);
        continue;
      }
      const next = `---\n${fm.join("")}${rewriteMemoryBody(body, [...entries, ...add])}`;
      const errsOld = validateCard(path, parseFm(fm));
      const errsNew = validateCard(path, parseFm(splitFm(next).fm));
      if (errsNew.some((e) => !errsOld.includes(e))) {
        out.rejected.push(`${label}记忆写入校验失败: ${errsNew.filter((e) => !errsOld.includes(e)).join("；")}`);
        continue;
      }
      await app.vault.modify(file as { path: string }, next);
    }
    out.added += add.length;
  }
  return out;
}

async function runRemember(app: VaultApi, act: SbAction): Promise<ActionResult> {
  const fail = (message: string): ActionResult => ({ ok: false, action: "remember", kind: "write", message });
  const label = memoryLabelOf(act.type);
  if (!label) return fail(`type 无效（可用：${Object.values(MEMORY_LABELS).join("/")} 或对应英文 type）`);
  const cap = memoryCap(label);
  const path = memoryCardPath(label);
  if (act.mode === "rewrite") {
    const lines = String(act.content ?? "")
      .split(/\n+/)
      .map((l) => l.replace(/^\s*-\s*/, "").replace(/\s+/g, " ").trim())
      .filter(Boolean)
      .map((l) => l.slice(0, MEMORY_ENTRY_MAX));
    if (!lines.length) return fail("rewrite 需要完整条目清单（content 每行一条）");
    if (lines.length > cap) return fail(`条目超上限（${lines.length} > ${cap}），先合并精简`);
    const file = app.vault.getAbstractFileByPath(path);
    if (!file) {
      const markdown = memoryCardMarkdown(label, lines);
      const errs = validateCard(path, parseFm(splitFm(markdown).fm));
      if (errs.length) return fail(`写入未执行（校验失败）: ${errs.join("；")}`);
      await ensureDir(app, path);
      await app.vault.create(path, markdown);
      return { ok: true, action: "remember", kind: "write", message: `已重写 📋 记忆-${label}（${lines.length}/${cap} 条） ${cardLink(path)}` };
    }
    const text = await app.vault.read(file as { path: string });
    const { fm, body } = splitFm(text);
    const next = `---\n${fm.join("")}${rewriteMemoryBody(body, lines)}`;
    const errsOld = validateCard(path, parseFm(fm));
    const errsNew = validateCard(path, parseFm(splitFm(next).fm));
    if (errsNew.some((e) => !errsOld.includes(e)))
      return fail(`写入未执行（新引入校验失败: ${errsNew.filter((e) => !errsOld.includes(e)).join("；")}）`);
    await app.vault.modify(file as { path: string }, next);
    return { ok: true, action: "remember", kind: "write", message: `已重写 📋 记忆-${label}（${lines.length}/${cap} 条） ${cardLink(path)}` };
  }
  const content = String(act.content ?? "");
  if (!content.trim()) return fail("缺少 content 参数（一句话记忆）");
  const out = await appendMemoryEntries(app, [{ label, content }], localNow().date);
  if (out.added) {
    const file = app.vault.getAbstractFileByPath(path);
    const entries = file ? parseMemoryEntries(await app.vault.read(file as { path: string })) : [];
    return { ok: true, action: "remember", kind: "write", message: `已记入 📋 记忆-${label}（${entries.length}/${cap} 条） ${cardLink(path)}` };
  }
  if (out.skipped) return { ok: true, action: "remember", kind: "write", message: "已在记忆中，未重复记录" };
  return fail(out.rejected[0] ?? "写入失败");
}

async function runReadMemory(app: VaultApi, act: SbAction): Promise<ActionResult> {
  const label = memoryLabelOf(act.type);
  if (!label) return { ok: false, action: "read_memory", kind: "query", message: `type 无效（可用：${Object.values(MEMORY_LABELS).join("/")}）` };
  const file = app.vault.getAbstractFileByPath(memoryCardPath(label));
  if (!file) return { ok: true, action: "read_memory", kind: "query", message: `尚无${label}记忆` };
  const entries = parseMemoryEntries(await app.vault.read(file as { path: string }));
  if (!entries.length) return { ok: true, action: "read_memory", kind: "query", message: `${label}记忆为空` };
  return {
    ok: true,
    action: "read_memory",
    kind: "query",
    message: `📋 记忆-${label}（${entries.length} 条）：\n${entries.map((e) => `- ${e}`).join("\n")}`,
  };
}

/** 动作名→固定卡类型（结果回喂按需注入类型记忆）；enrich/rename 回填的 touchedType 优先。 */
const ACTION_CARD_TYPE: Record<string, string> = {
  create_task: "task",
  complete_task: "task",
  log_session: "task",
  list_tasks: "task",
  count_tasks: "task",
  list_inbox: "task",
  create_meeting: "meeting",
  checkin_habit: "habit",
  create_report: "journal",
};

export function actionCardType(action: string, r?: ActionResult): string | null {
  return r?.touchedType || ACTION_CARD_TYPE[action] || null;
}

/** 类型记忆注入段（chat 结果回喂用）；无卡/空卡返回 null。 */
export async function typeMemorySection(app: VaultApi, type: string): Promise<string | null> {
  const label = memoryLabelOf(type);
  if (!label) return null;
  const file = app.vault.getAbstractFileByPath(memoryCardPath(label));
  if (!file) return null;
  const entries = parseMemoryEntries(await app.vault.read(file as { path: string }));
  if (!entries.length) return null;
  const tail = entries.slice(-25);
  return `# ${label}记忆（用户口径与历史教训，操作${label}类卡时遵守）\n${tail.map((e) => `- ${e}`).join("\n")}`;
}

/** create_card + properties：先建模板卡，再以真实路径走 enrich 的同一套受控校验。
 * 属性失败时保留 createdPath 并明确报告“卡已建、属性未全设”，重试不会覆盖已有卡。 */
async function runCreateCardWithProperties(app: VaultApi, act: SbAction, ctx?: ActionContext): Promise<ActionResult> {
  const properties = act.properties;
  if (properties !== undefined && (!properties || typeof properties !== "object" || Array.isArray(properties))) {
    return { ok: false, action: "create_card", kind: "write", message: "properties 须为属性对象" };
  }
  const props = properties ?? {};
  const allowed = new Set(["area", "project", "goal", "topic", "priority", "tags", "icon", "status", "source", "progress", "deadline", "frequency", "note", "evidence", "daily_checklist", "role", "org", "url", "author", "description"]);
  const unknown = Object.keys(props).filter((k) => !allowed.has(k));
  if (unknown.length) return { ok: false, action: "create_card", kind: "write", message: `不支持的创建属性: ${unknown.join("、")}` };
  for (const field of ["tags", "daily_checklist"]) {
    if (props[field] !== undefined && !Array.isArray(props[field])) return { ok: false, action: "create_card", kind: "write", message: `${field} 须为数组` };
  }
  const created = await runCreateCard(app, act, ctx);
  if (!created.ok || !Object.keys(props).length) return created;
  if (!created.createdPath) return { ...created, message: `${created.message}\n属性未应用于已有卡片；如需补空字段请用 enrich_card，覆盖须显式 force:true` };
  try {
    const enriched = await runEnrichCard(app, { ...props, action: "enrich_card", query: act.title, force: true } as SbAction, created.createdPath);
    return {
      ...created,
      ok: enriched.ok,
      message: `${created.message}\n${enriched.ok ? "属性设置" : "属性设置失败"}: ${enriched.message}${enriched.ok ? "" : "\n卡片已保留；请按失败原因用 enrich_card 补写（覆盖模板默认值需 force:true），不要重复建卡"}`,
    };
  } catch (e) {
    return { ...created, ok: false, message: `${created.message}\n属性设置失败: ${(e as Error).message}\n卡片已保留；请用 enrich_card 补写，不要重复建卡` };
  }
}

export async function runAction(app: VaultApi, act: SbAction, ctx?: ActionContext): Promise<ActionResult> {
  const kind: "write" | "query" = (QUERY_ACTIONS as readonly string[]).includes(act.action) ? "query" : "write";
  try {
    if (act.action === "count_tasks") return await runCountTasks(app);
    if (act.action === "list_tasks") return await runListTasks(app, act);
    if (act.action === "search_cards") return await runSearchCards(app, act);
    if (act.action === "list_inbox") return await runListInbox(app);
    if (act.action === "today_brief") return await runTodayBrief(app);
    if (act.action === "period_brief") return await runPeriodBrief(app, act);
    if (act.action === "create_report") return await runCreateReport(app, act);
    if (act.action === "create_card") return await runCreateCardWithProperties(app, act, ctx);
    if (act.action === "enrich_card") return await runEnrichCard(app, act);
    if (act.action === "write_section") return await runWriteSection(app, act);
    if (act.action === "log_session") return await runLogSession(app, act);
    if (act.action === "save_attachment") return await runSaveAttachment(app, act, ctx);
    if (act.action === "read_attachment") return await runReadAttachment(app, act);
    if (act.action === "rename_card") return await runRenameCard(app, act);
    if (act.action === "remember") return await runRemember(app, act);
    if (act.action === "read_memory") return await runReadMemory(app, act);
    const title = (act.title ?? "").trim();
    if (!title) return { ok: false, action: act.action, kind, message: "缺少 title 参数" };
    if (act.action === "create_task") return await runCreateTask(app, act);
    if (act.action === "create_meeting") return await runCreateMeeting(app, act);
    if (act.action === "complete_task") return await runCompleteTask(app, title);
    if (act.action === "checkin_habit") return await runCheckinHabit(app, title, act.note, act.noteMode);
    return { ok: false, action: act.action, kind, message: `未知动作 ${act.action}` };
  } catch (e) {
    return { ok: false, action: act.action, kind, message: `执行异常: ${(e as Error).message}` };
  }
}
