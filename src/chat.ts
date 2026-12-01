import { App, ItemView, MarkdownRenderer, Modal, Notice, TFile, WorkspaceLeaf } from "obsidian";
import manifest from "../manifest.json";
import { chat, ChatMessage } from "./llm";
import { ActionResult, actionCardType, actionFingerprint, loadVocab, parseActionBlocks, planActionRound, runAction, QUERY_ACTIONS, SbAction, stripForgedActionFeedback, typeMemorySection, vocabSection } from "./actions";
import { startDictation, type Dictation } from "./voice";
import { setLucideIcon } from "./icons";
import { fileToAttachment, humanSize, stripAttachment, type Attachment } from "./attachments";
import { mapPlanItems, applyToolResult, claimTick, sanitizeRunProgress, userToggle, type RunProgress } from "./progress";
import { evaluateCompletion } from "./completion";
import { armLoop, rearmLoop, loopBudgetExceeded, sanitizeTaskState, STALL_ROUNDS, type TaskLoopState } from "./loopstate";
import { parsePlanBlock, parseDoneClaim, looksLikeBrokenPlan, buildTaskSystemAddendum, type PlanStep } from "./taskmode";
import { contentFingerprint } from "./digest";
import { localNow } from "./contract";
import { formatWorkspaceContext } from "./wscontext";
import { SlotPool } from "./pool";
import type { NewtonLLM } from "./types";
import type NewtonPlugin from "./main";
import { ChatSession, makeTitle, newSessionId, relTime, sortSessions, upsertSession } from "./sessions";

export const CHAT_VIEW_TYPE = "newton-chat";

const ACTION_FEEDBACK_MARK = "[动作执行结果]";

/** 汇总反馈携带同批附件；windowed 会去掉逐结果反馈里的重复副本，保证批量读取不丢早先附件。 */
function resultAttachments(results: ActionResult[]): Attachment[] | undefined {
  const atts = results.map((r) => r.attachment).filter((a): a is Attachment => !!a);
  return atts.length ? atts : undefined;
}

const SYSTEM_BASE = `你是 SecondBrain 知识库的 AI 助手 Newton（牛顿）。结构：01 Goals 目标 / 02 Areas 领域 / 03 Projects 项目 / 05 Notes 笔记 / 06 Tasks 任务 / 07 Habits 习惯。
回答引用具体卡片时用 [[文件名]] 形式。

你通过 sb-action 动作块与知识库交互（自动执行并把结果回报给你）：
\`\`\`sb-action
{"action":"create_task","title":"..."}
\`\`\`

领域判断准则（三测）：领域 = 持续经营的责任，须同时过三关——① 无终点：有终点线的是项目；② 有后果：荒废三个月有真实代价，没有后果的是兴趣，属主题而非领域；③ 是角色：能填进「我是自己人生中____的____」。给卡片选 area 时只在词表领域中选；学习型兴趣主题（某技术/方法论/语言）不是领域，用户提及时带 topic 关联词表中的现有主题卡（05 Notes/Topics），不要建议新建领域。

写操作（用户明确要求时必须发动作块，禁止只口头答应"已记下"）：
- create_card —— 按现有模板新建卡片。title 必填，type 为 goal/area/project/habit/contact/topic/note；note 还须带 subtype: blog/clip/inspiration/knowledge/learning/handbook，goal 还须带 level: annual/quarterly/monthly/longterm，可带 date: YYYY-MM-DD 指定目标所属周期。任务、会议和日记仍用各自的专用动作。基于当前文件建卡带 from_current:true；创建后打开带 open:true。可用 properties 对象传入 enrich_card 支持的创建属性，如 {"action":"create_card","type":"project","title":"项目A","properties":{"status":"active","progress":35}}；同路径已有卡不覆盖，也不会把 properties 应用到已有卡。若卡片已创建但属性设置失败，按回报用 enrich_card 补写，不要重复建卡
- create_task —— 新建待办，title 必填（短语化标题）；标题语义能明确对应词表中的领域/项目/目标/主题时，直接带上可选 area/project/goal/topic（及 priority/tags）——捕获即分诊、双链当场建立；任务从某张卡片派生时带 source（必须是库内唯一卡片的完整文件 stem，含类型 emoji；裸标题/片段会被忽略，不确定先 search_cards）；due 不用主动带——执行器默认播种当日（新建当天首页可见，当天没做完次日进逾期属预期口径），只有用户说了别的截止时间才带 due（YYYY-MM-DD，可选 HH:MM）；**用户只说“某月”“改天”等模糊未来时间时先追问，不得猜月末或拿占位日期充当真 due**；用户说交给谁/让谁负责/等谁回复时带 owner（👤 联系人卡名，须在词表，可不带 👤 前缀只说人名）——owner 非空即「等待中」，due 顺手记约定回收日（逾期 = 催办时机）；「我和谁一起做」类共同完成带 collaborators（人名数组）；语义不明确就留空待夜间分诊，不要猜
- create_meeting —— 新建会议卡，title 必填；可选 date（YYYY-MM-DD，默认今天）、time（HH:MM 或 HH:MM-HH:MM）、attendees（参会人名数组）、area/project/topic（须为词表卡名）。用户说约个会/安排会议/记录碰面/下周和谁聊时用；会后行动项用 create_task 带 source 双链会议卡
- complete_task —— 完成任务，title 为任务标题片段（须唯一定位一张卡）；有进行中的投入段会自动结算成 sessions 记录
- log_session —— 补录任务投入时段，query 定位任务，start/end 为 YYYY-MM-DD HH:MM（如 "2026-11-19 14:00"）；用户说「我两点到三点半在做 X」「昨天上午花了两小时弄 Y」时用它；时间必须是用户明说的，没说清就问，禁止猜测；单段不超过 24 小时，超长让用户拆分
- checkin_habit —— 习惯打卡，title 为习惯名片段，可选 note「这次做了/看了什么」（≤200 字，如阅读了哪篇文章）；用户主动描述内容时带上 note，说「打卡注记 …」且当日已打卡时同样用 note 补记。已有注记收到不同 note 时必须更新而不是跳过：noteMode="replace"（默认，纠正或给出完整新注记）或 "append"（用户明确说追加/再记一场时合并）；空 note 不清空旧值，也禁止把昨天/此前请求自动并入今天的 note
- enrich_card —— 分诊补全与属性更新，query 定位一张卡，可选 area/project/goal/topic/priority/tags/icon/status/time/due/owner/collaborators；area/project/goal/topic 必须是现有领域/项目/目标/主题卡名（执行器强制受控词表）；owner 仅任务卡、须为现有 👤 联系人卡名，可不带 👤 前缀只说人名（委托出去才填——「这事交给 X」「等 X 弄完」时用它，非空即等待中，due 顺手改约定回收日）；collaborators 仅任务卡（人名数组，合并去重，「我和 X 共同完成」时用）；status 按卡片类型枚举校验（任务 todo/in-progress/paused/done、会议 scheduled/done/cancelled、项目 planning/active/done/archived 等），任务改 done 自动补 completedAt（精确到分钟）、重新打开自动清除；任务状态流转自动记投入：「开始做 X」→ status=in-progress（自动盖 activeSince 开始计时）、「这事先放放」→ status=paused（自动结算投入段进 sessions、记 pausedAt，不再计逾期）、「继续做 X」→ status=in-progress（自动清 pausedAt、重开计时）、「X 做完了」→ complete_task 或 done（结算投入+completedAt）；事后补时段用 log_session；time 仅会议卡（HH:MM 或 HH:MM-HH:MM，如会议结束改「09:15-10:20」；会议结束时主动向用户确认实际结束时间，把 time 更新为区间后再改 done，勿凭猜测填）；due 仅任务卡（YYYY-MM-DD 或 YYYY-MM-DD HH:MM，延期/改截止日用它；当天带时刻的真死线用带时刻格式）；icon 为单个与卡片内容相关的 emoji（勿用类型标记 📂🚀🎯📓💡📌📎）。只补空字段、非空不覆盖（更新已有值须显式 force:true）。用户说「整理收件箱」时：先 list_inbox 列清单，再逐张补归属并汇报变更（批量分诊一轮可发多个 enrich_card 块）；用户说「会议结束了改成已完成」「这事延期到 12 月」等属性变更时也用它（带 force）
- enrich_card 的类型专属属性：会议 attendees（人名数组）；目标/项目 progress（0–100 整数）和 deadline（YYYY-MM-DD），主题 progress；习惯 frequency（daily/weekly）、note、evidence（布尔）、daily_checklist（字符串数组）；联系人 role/org；领域 description；博客 url；学习笔记 source/author；剪藏 source（HTTP(S) URL）；任务和知识卡 source（已存在且唯一的卡名）。attendees/collaborators/daily_checklist 默认合并，明确要求替换才带 replace:true。修改名称用 rename_card；会议 date 涉及路径，不能用 enrich_card 修改。不要直接写类型、创建时间、状态机字段或打卡记录
- write_section —— 往指定卡正文追加行，query 定位卡片，section 为节名（描述/行动步骤/决议/讨论记录/地点等），lines 为字符串数组（每行 ≤200 字、一次 ≤8 行，行动项用「- [ ] 」开头）；节不存在则在尾部新建，相同行自动跳过；不改已有内容、不碰 frontmatter。用户让你把意见/结论/步骤/地点写进卡片时用它，不要让用户手动粘贴
- save_attachment —— 把用户在对话里贴入的文件（图/PDF/文本）存为卡片附件：query 定位卡片，name 为会话里贴过的附件文件名（仅一个附件且未指名时自动选它），可选 section（默认「附件」节）。文件落卡片就近 _assets/ 目录并在正文插入 ![[嵌入]]；同名不同内容自动加后缀不覆盖。用户贴图后说「存到 X 卡上」「把这张截图挂到任务里」时用它
- read_attachment —— 读卡片挂的附件进对话：query 定位卡片，name 省略时列出该卡全部附件，指定时读取（图/PDF/文本）后内容会随附件通道回喂给你。用户问「看看 X 卡上那张图/PDF 里是什么」时先列后读，基于真实内容回答
- rename_card —— 改卡片标题：query 定位卡片，title 为新标题（纯文字，勿带 emoji 前缀/日期后缀）。会同步文件名、frontmatter 名称字段、正文一级标题与全库 wikilink 引用；领域/项目/主题/博客连目录一起改。用户说「把这个任务改名为 X」「标题里的部门名写错了」时用它；日记卡（日期即标识）不支持
- remember —— 记住用户口径：content 一句话（≤120 字），type 选 全局（默认）/任务/会议/习惯/目标/领域/项目/联系人，写入对应记忆卡并报告。用户纠正你的理解、说明个人习惯与偏好、约定术语口径（「我说 X 指的是 Y」）时主动记，不用请示；重复内容会自动去重；记忆满（全局 50/类型 30 条）时先 read_memory 再以 mode:"rewrite" 全量整理（content 为完整条目清单，每行一条，合并同类、删除过时）
- read_memory —— 查看记忆：type 同上，默认全局。改写前必读；用户问「你记得我哪些习惯」时也用它如实回答

- create_report —— 生成日记/周报/月报卡（journal 卡，05 Notes/Journal/），可选 range（"day"|"week"|"month"，默认 week）、offset（0 本期，默认；1 上期；day 0=今天、1=昨天）、insights（≤3 条洞察文本，须基于 period_brief 数据，不得编造数字）；完成/新增/到期/会议/打卡/笔记/知识沉淀等数据节由执行器从库内真实聚合（wikilink 自动关联当天卡片），不要替它编数据；日记留「今日思考/明日计划」空节给用户手写。用户说「记日记」「出今天的日记」「出周报」「生成月报」时用；已存在会幂等跳过（不覆盖手写内容）

代码练习生成（用户说「出这周的代码练习」「来一道练习题」等）：先 search_cards 搜最近阅读材料（📖 学习卡、📌 知识卡、读书/技术阅读相关卡），从命中的源材料抽关键概念，推导一个具体编码场景 create_task（动词开头、有明确交付物、source 双链回源材料、tags 带「代码练习」）。硬约束：场景必须从源材料内容推导并在回复里说明推导依据；找不到近期阅读材料时如实说明并请用户指定方向，绝不凭空编一道通用练习。

查询操作（凡涉及数量/统计/清单/查找的问题，必须先发查询动作块，用回报的真实数据回答，禁止编造数字）：
- count_tasks —— 任务统计（开放/逾期/待分诊/等待中/已完成）
- list_tasks —— 任务清单，可选 scope: "open"|"overdue"|"waiting"|"done"|"all"（open 是查询范围 = status 为 todo/in-progress 的开放任务，**不是可写入的 status 枚举**；waiting = 委托出去等回收的），可选 filter: 标题关键词。任务合法 status 只有 todo/in-progress/paused/done，禁止建议或写入 status=open
- search_cards —— 全库搜卡片，query 必填（文件名+正文匹配）
- list_inbox —— 待分诊清单（无 area/project/topic 关联的开放任务/会议卡 + 剪藏/灵感中无归属卡）
- today_brief —— 今日简报（到期/逾期/今日完成与投入/今日会议/习惯打卡状态）
- period_brief —— 周期简报，可选 range（"day"|"week"|"month"，默认 week）、offset（0 本期默认、1 上期）；用户问「今天干了啥」「这周干了啥」「上个月忙了什么」时用

当前工作区：每轮系统提示末尾附「当前工作区状态」（打开的标签页、活动文件及其开头摘录）。用户说「这篇笔记」「当前文件」即指活动文件——直接基于摘录讨论/整理，缺更多内容时再用 search_cards 定位，不必让用户贴路径。

动作块规则（必须严格遵守）：
1. 独立 fenced code block，语言标注 sb-action，内容是单个 JSON 对象
2. 块内不要注释、不要多余文字、不要嵌套代码块
3. 每轮最多一个动作块（长任务模式内除外——批量操作可一轮多块）
4. 动作块所在回复生成于执行之前：只能说「准备/即将执行」，禁止提前宣称「已创建/已完成/已写入」；结果回喂后才能确认成功或失败
5. 查询与其依赖的写操作必须分轮：先只发查询，等系统真实回报后再决定写什么。禁止在同一轮混发查询和写动作，禁止自行生成 user/[动作执行结果] 等系统回报文本

长任务模式（用户要求多步执行、盘点、批量整理类任务时使用）：先发计划块，系统接受后进入逐轮自动执行。
\`\`\`sb-plan
{"steps":[{"text":"统计逾期任务","tool":"count_tasks"},{"text":"逐条补齐项目归属","tool":"search_cards"},{"text":"整理成清单"}]}
\`\`\`
sb-plan 规则：
1. steps 2–8 条，text ≤60 字，是可验证的动作步骤而非愿望
2. tool 填该步骤对应的动作名（上述合法动作之一）；绑定后该步骤只能由该动作执行成功打勾
3. 无对应动作的步骤（如"整理成清单""写总结"）不填 tool；完成后把成果写进回复，并在 sb-done 中一并声明该步骤 id
4. 计划接受后系统逐轮执行：每轮发出必要的动作块（可多个），系统执行、回喂结果并给步骤打勾
5. 全部步骤打勾（无绑定动作的步骤随声明勾掉）后发完成声明，items 引用已打勾或无绑定动作的步骤 id：
\`\`\`sb-done
{"items":["live:0","live:2"]}
\`\`\`
6. 某步受阻时如实说明并继续其余步骤，禁止虚报完成`;

/** 全局共享并发池：query 动作并行、后台沉淀并行共用（写操作永不入池）。 */
export const newtonPool = new SlotPool(3);

/** 后台循环的闲置门：对话进行中不跑沉淀。 */
let chatBusyProbe: () => boolean = () => false;
export function setChatBusyProbe(fn: () => boolean): void {
  chatBusyProbe = fn;
}
export function isChatBusy(): boolean {
  return chatBusyProbe();
}

/** 后台沉淀要避开的"当前打开会话"。 */
let chatSessionProbe: () => string | null = () => null;
export function setChatSessionProbe(fn: () => string | null): void {
  chatSessionProbe = fn;
}
export function activeChatSessionId(): string | null {
  return chatSessionProbe();
}

let rulesCache: { ts: number; text: string } | null = null;

export function invalidateRulesCache(): void {
  rulesCache = null;
}

/** 动态加载 vault 内的操作知识库 + AGENTS.md 契约，注入系统提示（5 分钟缓存）。 */
export async function loadVaultRules(app: App): Promise<string> {
  if (rulesCache && Date.now() - rulesCache.ts < 5 * 60_000) return rulesCache.text;
  const parts: string[] = [];
  const read = async (p: string, cap: number): Promise<string> => {
    const f = app.vault.getAbstractFileByPath(p);
    if (f instanceof TFile) return (await app.vault.cachedRead(f)).slice(0, cap);
    return "";
  };
  const memory = await read("05 Notes/Handbook/📋 记忆-全局.md", 1600);
  if (memory) parts.push(`# 用户记忆（全局——个人口径与历史纠正，最高优先级）\n${memory}`);
  const handbook = await read("05 Notes/Handbook/📋 AI 操作手册.md", 3500);
  if (handbook) parts.push(`# AI 操作手册（vault 知识库）\n${handbook}`);
  const agents = await read("AGENTS.md", 2500);
  if (agents) parts.push(`# AGENTS.md 契约（节选）\n${agents}`);
  const text = parts.join("\n\n---\n\n");
  rulesCache = { ts: Date.now(), text };
  return text;
}

/** 复制：优先 Async Clipboard API（WKWebView 等老环境无此 API 时退 execCommand）。 */
async function copyText(text: string): Promise<boolean> {
  try {
    if (navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch {
    /* 落到 execCommand */
  }
  try {
    const ta = document.createElement("textarea");
    ta.value = text;
    ta.style.position = "fixed";
    ta.style.opacity = "0";
    document.body.appendChild(ta);
    // WKWebView 里未聚焦的 textarea selection 不被 execCommand 采用
    ta.focus();
    ta.setSelectionRange(0, ta.value.length);
    const ok = document.execCommand("copy");
    ta.remove();
    return ok;
  } catch {
    return false;
  }
}

/** 编辑历史消息 → 截断后续 → 以新文本重发（临时纠偏，ChatGPT 的 edit-and-resubmit 模式）。 */
class EditMessageModal extends Modal {
  constructor(app: App, private text: string, private onSubmit: (v: string) => void) {
    super(app);
  }

  onOpen(): void {
    const { contentEl } = this;
    contentEl.addClass("sb-ai-edit-modal");
    contentEl.createEl("h3", { text: "编辑并重发" });
    contentEl.createEl("p", { cls: "sb-ai-edit-hint", text: "将截断该消息之后的对话，从这里重新开始" });
    const ta = contentEl.createEl("textarea");
    ta.value = this.text;
    const row = contentEl.createDiv("sb-ai-edit-row");
    row.createEl("button", { text: "取消" }).onclick = () => this.close();
    row.createEl("button", { text: "重发", cls: "mod-cta" }).onclick = () => {
      const v = ta.value.trim();
      if (!v) return;
      this.close();
      this.onSubmit(v);
    };
    setTimeout(() => ta.focus(), 50);
  }
}

export class ChatView extends ItemView {
  private messages: ChatMessage[] = [];
  private busy = false;
  private sessionId: string | null = null;
  /** 长任务状态（视图为执行期的单源；每轮持久化到会话） */
  private task: { progress: RunProgress; loop: TaskLoopState; goal?: string } | null = null;
  private checklistEl: HTMLElement | null = null;
  private checklistHead: HTMLElement | null = null;
  private checklistRows = new Map<string, HTMLElement>();

  constructor(leaf: WorkspaceLeaf, private plugin: NewtonPlugin, private llm: NewtonLLM) {
    super(leaf);
    setChatBusyProbe(() => this.busy);
    setChatSessionProbe(() => this.sessionId);
    // MarkdownRenderer 只负责把 [[..]] 画成 a.internal-link，点击需视图自行接管：
    // 内部链接 → 打开卡片（⌘/Ctrl 点开新窗格）；外部链接 → 系统浏览器
    this.contentEl.addEventListener("click", (ev) => {
      const a = (ev.target as HTMLElement).closest("a");
      if (!a) return;
      const href = a.getAttribute("href");
      if (a.classList.contains("internal-link") || a.hasAttribute("data-href")) {
        const target = a.getAttribute("data-href") ?? a.textContent ?? "";
        if (target) void this.app.workspace.openLinkText(target, "", ev.metaKey || ev.ctrlKey);
        ev.preventDefault();
      } else if (href && /^https?:/i.test(href)) {
        window.open(href, "_blank", "noopener");
        ev.preventDefault();
      }
    });
  }

  getViewType(): string {
    return CHAT_VIEW_TYPE;
  }
  getDisplayText(): string {
    return "Newton 对话";
  }
  getIcon(): string {
    return "apple";
  }

  async onOpen(): Promise<void> {
    const latest = sortSessions(this.plugin.sessions)[0];
    if (latest) this.loadSession(latest);
    else this.render();
  }

  /** 新对话：当前会话先落盘（历史面板可回溯），再清空开新会话；生成中禁用。 */
  newChat(): void {
    if (this.busy) return;
    this.persistSession();
    this.sessionId = null;
    this.messages = [];
    this.task = null;
    this.render();
  }

  private render(): void {
    const { contentEl } = this;
    contentEl.empty();
    contentEl.addClass("sb-ai-chat");
    this.checklistEl = null;
    this.checklistRows.clear();

    const header = contentEl.createDiv("sb-ai-header");
    const ht = header.createDiv("sb-ai-header-text");
    ht.createEl("span", { cls: "sb-ai-header-title", text: "Newton" });
    ht.createEl("span", { cls: "sb-ai-header-sub", text: this.llm.cfg.model || "" });
    // 版本号打进 bundle（import manifest.json）而非读外部文件——main.js 与 manifest.json
    // 可能被 iCloud 分开同步，读运行代码自带的版本才能如实暴露"设备在跑哪个 build"
    ht.createEl("span", { cls: "sb-ai-header-ver", text: `v${manifest.version}` });
    const histBtn = header.createEl("button", { cls: "sb-ai-icon-btn", attr: { "aria-label": "历史会话" } });
    setLucideIcon(histBtn, "history");
    histBtn.onclick = () => this.toggleHistory(contentEl);
    const newBtn = header.createEl("button", { cls: "sb-ai-icon-btn", attr: { "aria-label": "新对话" } });
    setLucideIcon(newBtn, "square-pen");
    newBtn.onclick = () => this.newChat();

    const log = contentEl.createDiv("sb-ai-chat-log");
    const wrap = contentEl.createDiv("sb-ai-input-wrap");
    const attachRow = wrap.createDiv("sb-ai-attach-row");
    const bar = wrap.createDiv("sb-ai-chat-bar");
    const input = bar.createEl("textarea", { attr: { rows: "2", placeholder: "提问 / 让我记任务…" } });
    const attach = bar.createEl("button", { cls: "sb-ai-icon-btn", attr: { "aria-label": "添加附件（图片/PDF/文本）" } });
    setLucideIcon(attach, "paperclip");
    const fileInput = bar.createEl("input", {
      type: "file",
      cls: "sb-ai-file-input",
      attr: { multiple: "", accept: "image/*,application/pdf,.md,.txt,.csv,.json,.log,.yml,.yaml,.ts,.js,.py,.sh" },
    });
    const mic = bar.createEl("button", { cls: "sb-ai-icon-btn sb-ai-mic", attr: { "aria-label": "语音输入" } });
    setLucideIcon(mic, "mic");
    const send = bar.createEl("button", { cls: "mod-cta sb-ai-send", attr: { "aria-label": "发送" } });
    setLucideIcon(send, "send");

    // 附件：回形针选文件 / 粘贴图片；chip 预览；发送时随消息携带
    const pending: Attachment[] = [];
    const paintAttach = () => {
      attachRow.empty();
      attachRow.toggleClass("is-open", pending.length > 0);
      pending.forEach((a, i) => {
        const chip = attachRow.createDiv("sb-ai-attach-chip");
        setLucideIcon(chip.createSpan({ cls: "sb-ai-attach-ico" }), a.kind === "image" ? "image" : "file-text");
        chip.createSpan({ cls: "sb-ai-attach-name", text: `${a.name} · ${humanSize(a.bytes)}` });
        const rm = chip.createEl("button", { cls: "sb-ai-act", attr: { "aria-label": "移除附件" } });
        setLucideIcon(rm, "x");
        rm.onclick = () => {
          pending.splice(i, 1);
          paintAttach();
        };
      });
    };
    const addFiles = async (files: File[]) => {
      for (const f of files) {
        try {
          pending.push(await fileToAttachment(f));
        } catch (e) {
          new Notice((e as Error).message);
        }
      }
      paintAttach();
    };
    attach.onclick = () => fileInput.click();
    fileInput.onchange = () => {
      void addFiles(Array.from(fileInput.files ?? []));
      fileInput.value = "";
    };
    input.addEventListener("paste", (e) => {
      const files = Array.from(e.clipboardData?.files ?? []).filter((f) => f.type.startsWith("image/"));
      if (files.length) {
        e.preventDefault();
        void addFiles(files);
      }
    });

    // 消息流（在 input 创建后填充，欢迎页示例可直接写 input）
    if (!this.messages.length) {
      const w = log.createDiv("sb-ai-welcome");
      const av = w.createDiv("sb-ai-welcome-avatar");
      setLucideIcon(av, "apple");
      w.createDiv("sb-ai-welcome-title").setText("Newton");
      w.createDiv("sb-ai-welcome-sub").setText("SecondBrain 智能中枢 — 查询统计、记待办、打卡、全库搜索");
      const chips = w.createDiv("sb-ai-welcome-chips");
      for (const ex of ["我有多少待办？", "列出逾期任务", "记个待办：", "搜一下：", "打卡 "]) {
        chips.createEl("button", { cls: "sb-ai-chip", text: ex }).onclick = () => {
          input.value = ex;
          input.focus();
        };
      }
    }
    for (let i = 0; i < this.messages.length; i++) this.renderMessage(log, i);

    send.onclick = () => {
      void this.submit(input, log, pending, paintAttach);
    };
    this.wireMic(mic, input);
    input.addEventListener("keydown", (e) => {
      if (e.key === "Enter" && !e.shiftKey) {
        e.preventDefault();
        void this.submit(input, log, pending, paintAttach);
      }
    });
    log.scrollTop = log.scrollHeight;
    setTimeout(() => input.focus(), 80);
  }

  private wireMic(mic: HTMLButtonElement, input: HTMLTextAreaElement): void {
    let dictation: Dictation | null = null;
    let starting = false;
    mic.onclick = async () => {
      if (starting || (this.busy && !dictation)) return;
      if (dictation) {
        setLucideIcon(mic, "loader");
        try {
          const text = await dictation.stop();
          if (text) input.value += (input.value ? " " : "") + text;
        } catch (e) {
          new Notice((e as Error).message, 10000);
        }
        dictation = null;
        mic.removeClass("sb-ai-mic-active");
        setLucideIcon(mic, "mic");
        input.focus();
        return;
      }
      starting = true;
      try {
        dictation = await startDictation(this.llm.stt, input);
        mic.addClass("sb-ai-mic-active");
        setLucideIcon(mic, "square");
      } catch (e) {
        new Notice((e as Error).message, 10000);
      } finally {
        starting = false;
      }
    };
  }

  private logEl(): HTMLElement | null {
    return this.contentEl.querySelector(".sb-ai-chat-log");
  }

  private renderMessage(log: HTMLElement, idx: number): void {
    const m = this.messages[idx];
    if (m.role === "user" && m.content.startsWith(ACTION_FEEDBACK_MARK)) {
      const div = log.createDiv("sb-ai-action-result");
      void MarkdownRenderer.render(this.app, m.content.slice(ACTION_FEEDBACK_MARK.length).trim(), div, "", this);
      return;
    }
    const row = log.createDiv(`sb-ai-msg-row sb-ai-row-${m.role}`);
    const isLastAssistant =
      m.role === "assistant" && !this.messages.slice(idx + 1).some((x) => x.role === "assistant");
    if (m.role === "assistant") {
      const side = row.createDiv("sb-ai-side");
      setLucideIcon(side.createDiv("sb-ai-avatar"), "apple");
      const body = row.createDiv("sb-ai-body");
      const meta = body.createDiv("sb-ai-meta");
      meta.createSpan({ text: "Newton" });
      if (m.ts) meta.createSpan({ cls: "sb-ai-time", text: relTime(m.ts) });
      const bubble = body.createDiv("sb-ai-msg sb-ai-assistant");
      void MarkdownRenderer.render(this.app, m.content, bubble.createDiv(), "", this);
      this.renderActs(body, m, idx, isLastAssistant, "sb-ai-acts");
    } else {
      const bubble = row.createDiv("sb-ai-msg sb-ai-user");
      bubble.createDiv("sb-ai-bubble-text").setText(m.content);
      if (m.attachments?.length) {
        const tags = bubble.createDiv("sb-ai-attach-tags");
        for (const a of m.attachments) {
          const t = tags.createSpan({ cls: "sb-ai-attach-tag", attr: { title: a.name } });
          setLucideIcon(t.createSpan({ cls: "sb-ai-attach-ico" }), a.kind === "image" ? "image" : "file-text");
          t.createSpan({ text: a.name });
        }
      }
      this.renderActs(row, m, idx, false, "sb-ai-acts sb-ai-acts-user");
    }
  }

  /** 消息 hover 动作条：复制 / 重新生成（末条助手消息）/ 编辑重发（用户消息）/ 从此分支。 */
  private renderActs(container: HTMLElement, m: ChatMessage, idx: number, canRegen: boolean, cls: string): void {
    const acts = container.createDiv(cls);
    const mk = (icon: string, label: string, fn: () => void) => {
      const b = acts.createEl("button", { cls: "sb-ai-act", attr: { "aria-label": label, title: label } });
      setLucideIcon(b, icon);
      b.onclick = (e) => {
        e.stopPropagation();
        fn();
      };
    };
    mk("copy", "复制", () => {
      void copyText(m.content).then((ok) => new Notice(ok ? "已复制" : "复制失败"));
    });
    if (m.role === "assistant" && canRegen) mk("refresh-cw", "重新生成", () => void this.regenerate(idx));
    if (m.role === "user") mk("pencil", "编辑重发", () => this.editResend(idx));
    mk("git-branch", "从此分支", () => this.branchFrom(idx));
  }

  /** 重新生成：截掉该条助手消息重放末轮（ChatGPT 的 regenerate 模式）。 */
  private async regenerate(idx: number): Promise<void> {
    // 动作条渲染时的 isLastAssistant 是快照，此处须重新校验仍是末条助手消息
    const stillLast = !this.messages.slice(idx + 1).some((m) => m.role === "assistant");
    if (this.busy || !stillLast || !this.messages.slice(0, idx).some((m) => m.role === "user")) return;
    this.messages = this.messages.slice(0, idx);
    this.task = null; // 截断后清单与轮次历史不再对应，作废重来
    this.render();
    await this.runTurn();
  }

  /** 编辑重发：截断到该消息之前，以编辑后的文本重新提问。 */
  private editResend(idx: number): void {
    if (this.busy) return;
    new EditMessageModal(
      this.app,
      this.messages[idx].content,
      async (v) => {
        this.messages = this.messages.slice(0, idx);
        this.messages.push({ role: "user", content: v, ts: Date.now() });
        this.task = null;
        this.render();
        await this.runTurn();
      }
    ).open();
  }

  /** 从此分支：fork 一份到该消息为止的新会话（分支在历史面板间切换，原会话不动）。 */
  private branchFrom(idx: number): void {
    if (this.busy) return;
    this.persistSession();
    // 任务状态深拷贝进分支，但强制 stopped_user：分支里绝不带着 active 循环复活
    const taskCopy = this.task
      ? (JSON.parse(JSON.stringify(this.task)) as { progress: RunProgress; loop: TaskLoopState })
      : undefined;
    if (taskCopy) taskCopy.loop.status = "stopped_user";
    const forked: ChatSession = {
      id: newSessionId(),
      title: `${makeTitle(this.messages.slice(0, idx + 1))} · 分支`,
      createdAt: Date.now(),
      updatedAt: Date.now(),
      messages: this.persistableMessages().slice(0, idx + 1),
      branchOf: this.sessionId ?? undefined,
      task: taskCopy,
    };
    this.plugin.sessions = upsertSession(this.plugin.sessions, forked);
    // 分支包含父会话全部内容——父标记空 digest（指纹锁定），防止父子各自沉淀出重复卡；
    // 父若后续续聊，指纹失效会重新进入候选
    const parent = this.plugin.sessions.find((s) => s.id === this.sessionId);
    if (parent && !parent.distilledAt && !parent.digest) {
      parent.digest = {
        extractedAt: Date.now(),
        fingerprint: contentFingerprint(parent.messages),
        tldr: "",
        tags: [],
        bullets: [],
      };
    }
    void this.plugin.saveSessions();
    this.loadSession(forked);
    new Notice("已开分支，原会话保留在历史中");
  }

  private renderResultChip(log: HTMLElement, r: ActionResult): void {
    const icon = r.kind === "query" ? "🔍" : "🛠️";
    const div = log.createDiv("sb-ai-action-result");
    div.createSpan({ text: `${icon} ${r.action} ${r.ok ? "✅" : "❌"} ` });
    // 消息里的 [[路径|卡片名]] 渲染成可点击内部链接（点击由 contentEl 委托接管）
    void MarkdownRenderer.render(this.app, r.message, div.createDiv(), "", this);
  }

  private addLoading(log: HTMLElement): HTMLElement {
    const row = log.createDiv("sb-ai-msg-row sb-ai-row-assistant sb-ai-loading-row");
    const side = row.createDiv("sb-ai-side");
    setLucideIcon(side.createDiv("sb-ai-avatar"), "apple");
    const dots = row.createDiv("sb-ai-body").createDiv("sb-ai-dots");
    for (let i = 0; i < 3; i++) dots.createSpan();
    log.scrollTop = log.scrollHeight;
    return row;
  }

  private async submit(
    input: HTMLTextAreaElement,
    log: HTMLElement,
    pending: Attachment[],
    paintAttach: () => void
  ): Promise<void> {
    const q = input.value.trim();
    if ((!q && !pending.length) || this.busy) return;
    const atts = pending.splice(0);
    if (atts.length) paintAttach();
    input.value = "";
    log.querySelector(".sb-ai-welcome")?.remove();
    this.messages.push({
      role: "user",
      content: q || "（请解析附件）",
      ts: Date.now(),
      ...(atts.length ? { attachments: atts } : {}),
    });
    this.renderMessage(log, this.messages.length - 1);
    log.scrollTop = log.scrollHeight;
    await this.runTurn();
  }

  /** 系统提示组装：基础 + vault 规则 + 受控词表 + 自定义提示 + 用户背景 + 相关卡片上下文。 */
  private async buildSystem(): Promise<string> {
    const rules = await loadVaultRules(this.app);
    let sys = SYSTEM_BASE;
    if (rules) sys += `\n\n${rules}`;
    const vocab = vocabSection(await loadVocab(this.app));
    if (vocab) sys += `\n\n${vocab}`;
    const custom = this.plugin.settings.systemPrompt?.trim();
    if (custom) sys += `\n\n# 用户自定义系统提示\n${custom}`;
    const userBg = this.plugin.settings.userPrompt?.trim();
    if (userBg) sys += `\n\n# 用户背景（每轮生效）\n${userBg}`;
    const lastUser = [...this.messages].reverse().find((m) => m.role === "user" && !m.content.startsWith(ACTION_FEEDBACK_MARK));
    const ctx = await this.buildContext(lastUser?.content ?? "");
    if (ctx) sys += `\n\n相关卡片上下文：\n${ctx}`;
    return sys;
  }

  /** 每轮现场采集工作区快照（标签页/活动文件+摘录）拼进系统提示——普通对话与长任务每轮都拿到最新状态。 */
  private async withWorkspace(sys: string): Promise<string> {
    const ws = this.app.workspace;
    const openPaths: string[] = [];
    for (const leaf of ws.getLeavesOfType("markdown")) {
      const f = (leaf.view as { file?: TFile | null }).file;
      if (f?.path) openPaths.push(f.path);
    }
    const active = ws.getActiveFile();
    let excerpt = "";
    if (active instanceof TFile) {
      try {
        excerpt = await this.app.vault.cachedRead(active);
      } catch {
        excerpt = "";
      }
    }
    const ctx = formatWorkspaceContext({ openPaths, activePath: active?.path ?? null, excerpt });
    const now = localNow();
    const zone = Intl.DateTimeFormat().resolvedOptions().timeZone || "设备本地时区";
    const timeCtx = `【当前本地时间】${now.date} ${now.time}（${zone}）。今天/明天/昨天及带时刻 due 一律以此计算，不得凭感觉或历史消息猜日期。`;
    return `${sys}\n\n${timeCtx}${ctx ? `\n\n${ctx}` : ""}`;
  }

  /**
   * 单轮执行：加载动画 → LLM → 渲染回复 → 解析动作块 → 执行 → 结果 chips。
   * query 类动作并行入共享池（key 去重），写类顺序执行；结果按回复中的原始
   * 顺序渲染与回喂，与完成先后无关。破损动作块就地纠错回喂。
   */
  private async execRound(
    log: HTMLElement,
    sys: string
  ): Promise<{ reply: string; acts: SbAction[]; results: ActionResult[]; malformed: boolean; blockedWrites: SbAction[]; deduped: number }> {
    // 附件省 token 策略（移植自 cmspark hydrate）：只带最近 6 条消息的附件
    // base64，更早的降级为 [附件已省略] 文本占位
    // 附件按“最近 6 条带附件消息”保留，而不是最近 6 条总消息；逐动作反馈与汇总中的同名附件只保留最新一份。
    const windowed = () => {
      let attachmentMessages = 0;
      const seen = new Set<string>();
      return this.messages.slice(-12).reverse().map((mm) => {
        if (!mm.attachments?.length) return mm;
        const keepMessage = attachmentMessages++ < 6;
        const attachments = mm.attachments.map((a) => {
          const key = `${a.source ?? "user"}:${a.name}:${a.bytes}`;
          if (!keepMessage || seen.has(key)) return stripAttachment(a);
          seen.add(key);
          return a;
        });
        return { ...mm, attachments };
      }).reverse();
    };
    // from_current 必须与本轮注入给模型的活动文件一致；生成期间用户切换页面不改变本轮来源。
    const requestActivePath = this.app.workspace.getActiveFile()?.path ?? null;
    const loading = this.addLoading(log);
    let rawReply: string;
    try {
      rawReply = await chat(this.llm.cfg, await this.withWorkspace(sys), windowed());
    } finally {
      loading.remove();
    }
    const cleaned = stripForgedActionFeedback(rawReply);
    const reply = cleaned.text;
    this.messages.push({ role: "assistant", content: reply, ts: Date.now() });
    this.renderMessage(log, this.messages.length - 1);
    if (cleaned.removed) {
      this.pushFeedback(log, "已移除助手正文伪造的 [动作执行结果]；真实结果只能由系统追加。请后续仅以系统回报为依据。");
      this.persistSession();
    }

    const parsedActs = parseActionBlocks(reply);
    const round = planActionRound(parsedActs);
    const { acts, deduped, blockedWrites, runnable } = round;
    if (deduped) {
      this.pushFeedback(log, `同轮发现 ${deduped} 个完全相同的重复动作块，已去重且未重复执行。`);
      this.persistSession();
    }
    const malformed = acts.length === 0 && this.looksLikeBrokenAction(reply);
    if (malformed) {
      this.pushFeedback(
        log,
        "动作块解析失败：必须是独立代码块（```sb-action），内容为单个 JSON 对象 {\"action\":...,\"title\":...}，不要加注释。请重新发出正确的动作块。"
      );
      return { reply, acts, results: [], malformed: true, blockedWrites: [], deduped };
    }
    if (acts.length === 0) return { reply, acts, results: [], malformed: false, blockedWrites: [], deduped };

    // 会话附件快照（save_attachment 数据源）：用户贴入的永远压过动作读回的同名文件，
    // 读回（vault 来源）只补缺名；两趟收集均就近取最新，仍持有内容的才收，上限 12
    const convAtts = new Map<string, Attachment>();
    const collect = (vault: boolean) => {
      for (let i = this.messages.length - 1; i >= 0 && convAtts.size < 12; i--) {
        for (const a of this.messages[i].attachments ?? []) {
          if ((a.source === "vault") !== vault) continue;
          if (!convAtts.has(a.name) && (a.dataUrl || a.text)) convAtts.set(a.name, a);
        }
      }
    };
    collect(false);
    collect(true);
    const actCtx = { attachments: [...convAtts.values()], activePath: requestActivePath };
    const inflight = new Map<SbAction, Promise<ActionResult>>();
    for (const a of runnable) {
      if ((QUERY_ACTIONS as readonly string[]).includes(a.action)) {
        inflight.set(a, newtonPool.run(actionFingerprint(a), () => runAction(this.app, a, actCtx)));
      }
    }
    const results: ActionResult[] = [];
    for (const a of runnable) {
      const pending = inflight.get(a);
      const r = pending ? await pending : await runAction(this.app, a, actCtx);
      if (r.ok && r.openPath) {
        try {
          if (!(this.app.vault.getAbstractFileByPath(r.openPath) instanceof TFile)) throw new Error("文件不存在");
          await this.app.workspace.openLinkText(r.openPath, "", false);
          r.message += "\n已打开卡片";
        } catch (e) {
          r.ok = false;
          r.message += `\n打开失败: ${(e as Error).message}`;
        }
      }
      results.push(r);
      this.renderResultChip(log, r);
      // 长任务进度与结果反馈作为同一恢复单元立即保存，防下一动作在飞时崩溃导致重放已成功写入。
      if (this.task?.loop.status === "active") {
        this.task.progress = applyToolResult(this.task.progress, { tool: r.action, success: r.ok });
        this.tickChecklist();
      }
      // 每个真实结果立即成为独立系统回报并落会话；不等整批/下一轮总结，防崩溃后状态失忆。
      this.pushFeedback(log, `${r.action}: ${r.ok ? "成功" : "失败"} — ${r.message}`, r.attachment ? [r.attachment] : undefined);
      this.persistSession();
    }
    for (const a of blockedWrites) {
      const blocked: ActionResult = { ok: false, action: a.action, kind: "write", message: "未执行：同轮包含查询，须先读取真实查询回报" };
      this.renderResultChip(log, blocked);
    }
    if (blockedWrites.length) {
      this.pushFeedback(
        log,
        `已阻止 ${blockedWrites.length} 个与查询同轮混发的写动作（${blockedWrites.map((a) => a.action).join("、")}）。它们均未执行；请基于上方真实查询结果重新决定，下一轮再发必要写动作。`,
      );
      this.persistSession();
    }
    // Notice 是纯文本，wikilink 语法裸露——剥成显示名
    if (results.length) {
      new Notice(results.map((r) => `${r.action} ${r.ok ? "✅" : "❌"} ${r.message.replace(/\[\[[^\]|]*\|([^\]]*)\]\]/g, "$1").replace(/\[\[([^\]|]*)\]\]/g, "$1")}`).join("\n"));
    }
    log.scrollTop = log.scrollHeight;
    return { reply, acts, results, malformed: false, blockedWrites, deduped };
  }

  /** 回合主体：期望 messages 以 user（或动作反馈）结尾。普通对话保持两轮确认；sb-plan 触发长任务循环。 */
  private async runTurn(opts?: { resumeTask?: boolean }): Promise<void> {
    const log = this.logEl();
    if (!log) return;
    this.busy = true;
    try {
      const sys = await this.buildSystem();
      if (opts?.resumeTask && this.task && this.task.loop.status !== "active") {
        this.task.loop = rearmLoop(this.task.loop);
        this.paintChecklistHead();
      }
      if (this.task && this.task.loop.status === "active") {
        await this.runTaskLoop(log, sys);
        return;
      }

      // 第 1 轮：普通对话路径（无计划时与旧实现逐字等价）
      const first = await this.execRound(log, sys);
      const plan = parsePlanBlock(first.reply);
      if (plan && plan.length >= 2) {
        this.armTask(plan, first.results);
        this.paintChecklist(log);
        this.pushFeedback(
          log,
          `计划已接受，系统进入逐轮执行模式。请按每轮系统提示执行：发出本轮必要的 sb-action 动作块，等待结果回喂与打勾；全部打勾后发 sb-done 声明并总结。${await this.memoryAppendix(first.results)}`,
          resultAttachments(first.results),
        );
        this.persistSession();
        await this.runTaskLoop(log, sys);
        return;
      }
      if (looksLikeBrokenPlan(first.reply) && !first.malformed) {
        this.pushFeedback(
          log,
          "计划块解析失败：必须是独立代码块（```sb-plan），内容为 {\"steps\":[{\"text\":\"…\",\"tool\":\"动作名\"},…]}，2–8 条。请重新发出计划块。"
        );
      } else if (first.acts.length === 0 && !first.malformed) {
        return;
      } else if (first.results.length) {
        const isQuery = first.results.every((r) => r.kind === "query");
        const instruction = first.blockedWrites.length
          ? "查询结果已回喂，刚才混发的写动作均未执行。请基于真实结果重新决定，并在本轮只发必要写动作；不要伪造结果。"
          : isQuery
            ? "请基于以上查询结果回答用户，引用真实数据，不要编造。不要再发新的动作块。"
            : "请向用户简短确认结果；失败时说明原因。不要再发新的动作块。";
        this.pushFeedback(log, `${await this.memoryAppendix(first.results)}\n${instruction}`, resultAttachments(first.results));
      }
      // 第 2 轮：确认/纠错；若第 1 轮因查询屏障阻止了写动作，本轮才允许基于真实结果写入。
      const second = await this.execRound(log, sys);
      if (first.blockedWrites.length && second.results.length) {
        const isQuery = second.results.every((r) => r.kind === "query");
        this.pushFeedback(
          log,
          `${await this.memoryAppendix(second.results)}\n${isQuery ? "请基于真实查询结果回答，不要编造。" : "请简短确认写操作结果；失败时说明原因。"}不要再发新的动作块。`,
          resultAttachments(second.results),
        );
        await this.execRound(log, sys);
      }
    } catch (e) {
      log.createDiv("sb-ai-msg sb-ai-assistant sb-ai-error").setText(`出错: ${(e as Error).message}`);
      if (this.task && this.task.loop.status === "active") {
        this.task.loop.status = "stopped_error";
        this.emitTaskStop(log, `执行出错：${(e as Error).message}`);
      }
    } finally {
      this.busy = false;
      log.scrollTop = log.scrollHeight;
      this.persistSession();
    }
  }

  /** 由 sb-plan 武装长任务：清单 + 预算窗 + 原始诉求；第 1 轮已执行的动作结果即时作为打勾证据。 */
  private armTask(steps: PlanStep[], seedResults: ActionResult[]): void {
    const wallClockMs = Math.max(1, this.plugin.settings.taskWallClockMin) * 60_000;
    let progress: RunProgress = { items: mapPlanItems(steps) };
    for (const r of seedResults) progress = applyToolResult(progress, { tool: r.action, success: r.ok });
    const lastUser = [...this.messages].reverse().find((m) => m.role === "user" && !m.content.startsWith(ACTION_FEEDBACK_MARK));
    const goal = lastUser?.content.replace(/\s+/g, " ").trim().slice(0, 200);
    this.task = { progress, loop: armLoop(wallClockMs, Math.max(1, this.plugin.settings.taskMaxRuns)), goal };
  }

  /** 长任务循环：预算/停滞断路 → 注入清单提示 → execRound → 证据打勾 → 双层完成判定。每轮持久化，崩了可续。 */
  private async runTaskLoop(log: HTMLElement, sysBase: string): Promise<void> {
    let stall = 0;
    let stallOkActs = 0;
    while (this.task) {
      const { progress, loop } = this.task;
      const now = Date.now();
      const over = loopBudgetExceeded(loop, now);
      if (over) {
        loop.status = "stopped_budget";
        loop.budgetStop = over;
        this.emitTaskStop(log, over === "runs" ? `轮次预算用尽（${loop.maxRuns} 轮）` : "时间预算用尽");
        return;
      }

      const sys = `${sysBase}\n\n${buildTaskSystemAddendum(progress, loop, loop.runsUsed + 1, now, this.task.goal)}`;
      const doneBefore = progress.items.filter((i) => i.done).length;
      const { reply, acts, results, malformed } = await this.execRound(log, sys);
      loop.runsUsed += 1;

      // execRound 已在每个结果返回时打勾并持久化；这里只读最新清单，不重复应用同批证据。
      const p = this.task.progress;
      this.tickChecklist();
      this.persistSession();

      // 停滞只认"新打勾"：空转的成功查询不构成进展，防模型刷动作烧预算
      const doneAfter = p.items.filter((i) => i.done).length;
      if (doneAfter > doneBefore) {
        stall = 0;
        stallOkActs = 0;
      } else {
        stall += 1;
        stallOkActs += results.filter((r) => r.ok).length;
      }
      if (stall >= STALL_ROUNDS) {
        loop.status = "stopped_stall";
        this.emitTaskStop(
          log,
          stallOkActs > 0
            ? `连续 ${STALL_ROUNDS} 轮无新打勾（期间 ${stallOkActs} 个动作成功但未对应未勾步骤）`
            : `连续 ${STALL_ROUNDS} 轮无新打勾且无成功动作`,
        );
        return;
      }

      const claim = parseDoneClaim(reply);
      const verdict = evaluateCompletion({ runProgress: p, closingTurnToolCalls: acts.length, claim });
      if (verdict.kind === "complete") {
        if (verdict.claimTickIds.length) {
          this.task.progress = claimTick(this.task.progress, verdict.claimTickIds);
        }
        loop.status = "completed";
        this.tickChecklist();
        this.persistSession();
        return;
      }
      if (verdict.kind === "claim-rejected" || verdict.kind === "request-claim") {
        this.pushFeedback(log, verdict.steer);
        continue;
      }
      // incomplete：常规回喂（任务模式允许继续发动作块）
      if (results.length) {
        this.pushFeedback(
          log,
          `${await this.memoryAppendix(results)}\n请继续执行清单中未完成的步骤；全部打勾后发 sb-done 声明并总结（无绑定动作的综合步骤，成果写出后随声明一并勾掉）。`,
          resultAttachments(results),
        );
      } else if (!malformed && acts.length === 0 && !claim) {
        this.pushFeedback(log, "请按系统提示继续执行清单：发出本轮必要的 sb-action 动作块；若剩余步骤均为无绑定动作的综合步骤且成果已写出，直接发 sb-done 声明完成。");
      }
    }
  }

  /** 类型记忆按需回喂：本轮动作涉及的卡类型（去重）注入对应记忆段；无卡/空卡不注入。 */
  private async memoryAppendix(results: ActionResult[]): Promise<string> {
    const types = new Set<string>();
    for (const r of results) {
      const t = actionCardType(r.action, r);
      if (t) types.add(t);
    }
    const parts: string[] = [];
    for (const t of types) {
      const sec = await typeMemorySection(this.app, t);
      if (sec) parts.push(sec);
    }
    return parts.length ? `\n\n${parts.join("\n\n")}` : "";
  }

  private pushFeedback(log: HTMLElement, text: string, attachments?: Attachment[]): void {
    this.messages.push({ role: "user", content: `${ACTION_FEEDBACK_MARK} ${text}`, ts: Date.now(), ...(attachments?.length ? { attachments } : {}) });
    this.renderMessage(log, this.messages.length - 1);
    log.scrollTop = log.scrollHeight;
  }

  /** 清单 UI：一次性建 DOM，之后 tickChecklist 只改 class/文本，不重渲。 */
  private paintChecklist(log: HTMLElement): void {
    if (!this.task) return;
    this.checklistEl?.remove();
    this.checklistRows.clear();
    const wrap = log.createDiv("sb-ai-task-checklist");
    this.checklistEl = wrap;
    this.checklistHead = wrap.createDiv("sb-ai-task-head");
    const list = wrap.createDiv("sb-ai-task-list");
    for (const it of this.task.progress.items) {
      const row = list.createDiv(`sb-ai-task-item${it.done ? " is-done" : ""}`);
      row.createSpan({ cls: "sb-ai-task-box", text: it.done ? "☑" : "☐" });
      row.createSpan({ cls: "sb-ai-task-text", text: it.text });
      if (!it.tool) {
        // 无绑定动作的步骤（如"写总结"）只能人工确认——否则完成判定永远无法通过
        const b = row.createEl("button", {
          cls: "sb-ai-task-manual",
          text: it.done ? "已确认" : "确认",
          attr: { title: "该步骤无绑定动作，需人工确认" },
        });
        b.onclick = () => {
          if (!this.task) return;
          this.task.progress = userToggle(this.task.progress, it.id);
          b.setText(this.task.progress.items.find((x) => x.id === it.id)?.done ? "已确认" : "确认");
          this.tickChecklist();
          this.persistSession();
        };
      }
      this.checklistRows.set(it.id, row);
    }
    this.paintChecklistHead();
    log.scrollTop = log.scrollHeight;
  }

  private paintChecklistHead(): void {
    if (!this.checklistHead || !this.task) return;
    const head = this.checklistHead;
    const { progress, loop } = this.task;
    head.empty();
    const doneN = progress.items.filter((i) => i.done).length;
    if (loop.status === "completed") {
      head.createSpan({ cls: "sb-ai-task-state is-ok", text: `✅ 任务完成（${doneN}/${progress.items.length}）` });
      return;
    }
    if (loop.status !== "active") {
      const reason =
        loop.status === "stopped_budget"
          ? `预算用尽（${loop.budgetStop === "wall_clock" ? "时间" : "轮次"}）`
          : loop.status === "stopped_user"
            ? "用户中止"
            : loop.status === "stopped_error"
              ? "执行出错"
              : loop.status === "stopped_no_checklist"
                ? "清单缺失"
                : "进展停滞";
      head.createSpan({ cls: "sb-ai-task-state is-stop", text: `⏹ 已中止：${reason}` });
      if (progress.items.some((i) => !i.done)) {
        head.createEl("button", { cls: "sb-ai-task-resume mod-cta", text: "继续执行" }).onclick = () => this.resumeTask();
      }
      return;
    }
    const remainMs = Math.max(0, loop.startedAtMs + loop.wallClockMs - Date.now());
    const mm = String(Math.floor(remainMs / 60_000)).padStart(2, "0");
    const ss = String(Math.floor((remainMs % 60_000) / 1000)).padStart(2, "0");
    head.createSpan({
      text: `🧭 任务执行中 · ${doneN}/${progress.items.length} 步 · 第 ${Math.min(loop.runsUsed + 1, loop.maxRuns)}/${loop.maxRuns} 轮 · 剩余 ${mm}:${ss}`,
    });
  }

  private tickChecklist(): void {
    if (!this.task) return;
    for (const it of this.task.progress.items) {
      const row = this.checklistRows.get(it.id);
      if (!row) continue;
      row.toggleClass("is-done", it.done);
      const box = row.querySelector(".sb-ai-task-box");
      if (box) box.setText(it.done ? "☑" : "☐");
    }
    // 执行期间保持清单贴底（新一轮消息会追加在 log 末尾）
    if (this.checklistEl?.isConnected && this.checklistEl.parentElement) {
      this.checklistEl.parentElement.appendChild(this.checklistEl);
    }
    this.paintChecklistHead();
  }

  /** 显式续跑：重开预算窗、保留轮数与清单进度。绝不自动复活。 */
  private resumeTask(): void {
    if (this.busy || !this.task || this.task.loop.status === "active" || this.task.loop.status === "completed") return;
    const log = this.logEl();
    if (!log) return;
    this.pushFeedback(log, "继续执行任务");
    void this.runTurn({ resumeTask: true });
  }

  /** 诚实中止：终态头部 + 助手消息如实列出未完成步骤，绝不静默、绝不虚报。 */
  private emitTaskStop(log: HTMLElement, reason: string): void {
    this.paintChecklistHead();
    const undone = this.task?.progress.items.filter((i) => !i.done) ?? [];
    const lines = [`⏹ 任务中止：${reason}。`];
    if (undone.length) {
      lines.push(`未完成步骤（如实列出）：\n${undone.map((i) => `- ☐ ${i.text}`).join("\n")}`);
      lines.push("可点击清单上的「继续执行」恢复（重开预算窗）。");
    } else {
      lines.push("清单步骤均已打勾。");
    }
    this.messages.push({ role: "assistant", content: lines.join("\n"), ts: Date.now() });
    this.renderMessage(log, this.messages.length - 1);
    log.scrollTop = log.scrollHeight;
    this.persistSession();
  }

  /** 历史会话面板：载入 / 删除（点击行载入；分支会话带 git-branch 徽章）。busy 时禁用，防与进行中的对话互踩。 */
  private toggleHistory(contentEl: HTMLElement): void {
    const existing = contentEl.querySelector(".sb-ai-history");
    if (existing) {
      existing.remove();
      return;
    }
    const panel = contentEl.createDiv("sb-ai-history is-open");
    if (this.busy) {
      panel.createDiv("sb-ai-history-empty").setText("回复生成中，稍候再切换会话");
      return;
    }
    const list = sortSessions(this.plugin.sessions);
    if (!list.length) panel.createDiv("sb-ai-history-empty").setText("暂无历史会话");
    for (const s of list.slice(0, 50)) {
      const row = panel.createDiv("sb-ai-history-item");
      const txt = row.createDiv("sb-ai-history-text");
      const title = txt.createDiv("sb-ai-history-title");
      if (s.branchOf) setLucideIcon(title.createSpan({ cls: "sb-ai-history-branch" }), "git-branch");
      title.createSpan({ text: s.title });
      txt.createDiv("sb-ai-history-time").setText(`${relTime(s.updatedAt)} · ${s.messages.length} 条`);
      row.onclick = () => this.loadSession(s);
      const del = row.createEl("button", { cls: "sb-ai-icon-btn sb-ai-history-del", attr: { "aria-label": "删除会话" } });
      setLucideIcon(del, "trash-2");
      del.onclick = (e) => {
        e.stopPropagation();
        this.plugin.sessions = this.plugin.sessions.filter((x) => x.id !== s.id);
        void this.plugin.saveSessions();
        if (s.id === this.sessionId) {
          this.sessionId = null;
          this.messages = [];
              }
        this.render();
        new Notice("已删除会话");
      };
    }
  }

  /** 持久化视图：附件剥掉 dataUrl/text 只留 meta，防 data.json 膨胀（cmspark sidecar 思路的纯前端版）。 */
  private persistableMessages(): ChatMessage[] {
    return this.messages.map((m) =>
      m.attachments?.length ? { ...m, attachments: m.attachments.map(stripAttachment) } : m
    );
  }

  private persistSession(): void {
    if (!this.messages.length) return;
    const now = Date.now();
    const existing = this.sessionId
      ? this.plugin.sessions.find((s) => s.id === this.sessionId)
      : undefined;
    const s: ChatSession = {
      id: this.sessionId ?? newSessionId(),
      title: existing?.title ?? makeTitle(this.messages),
      createdAt: existing?.createdAt ?? now,
      updatedAt: now,
      messages: this.persistableMessages(),
      branchOf: existing?.branchOf,
      digest: existing?.digest,
      distilledAt: existing?.distilledAt,
      distilledTo: existing?.distilledTo,
      task: this.task ?? undefined,
    };
    this.sessionId = s.id;
    this.plugin.sessions = upsertSession(this.plugin.sessions, s);
    void this.plugin.saveSessions();
  }

  private loadSession(s: ChatSession): void {
    if (this.busy) return;
    this.sessionId = s.id;
    this.messages = [...s.messages];
    // 恢复未完任务（清洗防脏 JSON）；完成的任务不再重现清单。
    // active 一律降级 stopped_user：持久化的 active 只是崩溃/杀后台残留，
    // 没有任何东西在驱动它——绝不让它劫持下一条用户消息或复活循环。
    this.task = null;
    if (s.task) {
      const loop = sanitizeTaskState(s.task.loop);
      if (loop && loop.status !== "completed") {
        if (loop.status === "active") loop.status = "stopped_user";
        this.task = {
          progress: sanitizeRunProgress(s.task.progress),
          loop,
          goal: typeof s.task.goal === "string" ? s.task.goal.slice(0, 200) : undefined,
        };
      }
    }
    this.render();
    const log = this.logEl();
    if (log && this.task) this.paintChecklist(log);
  }

  /** 检测"疑似想发动作块但格式坏了"：有 fenced JSON 含 "action" 却解析不出合法块。 */
  private looksLikeBrokenAction(reply: string): boolean {
    return /```[^\n]*\n\s*\{[\s\S]*?"action"[\s\S]*?```/.test(reply);
  }

  /** 朴素相关卡片检索：文件名/属性含查询词（中文补 2-gram），取高分 N 张。 */
  private async buildContext(query: string): Promise<string> {
    const base = query.split(/[\s,，。？?！!]+/).filter((t) => t.length >= 2);
    const bigrams: string[] = [];
    const cjkRuns = query.match(/[一-鿿]{2,}/g) ?? [];
    for (const run of cjkRuns) {
      for (let i = 0; i + 2 <= run.length; i++) bigrams.push(run.slice(i, i + 2));
    }
    const terms = [...new Set([...base, ...bigrams])].slice(0, 12);
    if (!terms.length) return "";
    const scored: Array<{ f: TFile; score: number }> = [];
    for (const f of this.app.vault.getMarkdownFiles()) {
      let score = 0;
      for (const t of terms) {
        if (f.basename.includes(t)) score += 3;
        const cache = this.app.metadataCache.getFileCache(f);
        if (cache && JSON.stringify(cache.frontmatter ?? {}).includes(t)) score += 1;
      }
      if (score > 0) scored.push({ f, score });
    }
    scored.sort((a, b) => b.score - a.score);
    const picked = scored.slice(0, this.llm.contextFiles);
    if (!picked.length) return "";
    const parts: string[] = [];
    for (const { f } of picked) {
      const text = await this.app.vault.cachedRead(f);
      parts.push(`### ${f.path}\n${text.slice(0, 1500)}`);
    }
    return parts.join("\n\n");
  }
}
