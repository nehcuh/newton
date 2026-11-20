import { Notice, Plugin, WorkspaceLeaf } from "obsidian";
import { DEFAULT_SETTINGS, NewtonSettings, NewtonSettingTab } from "./settings";
import { LLMConfig } from "./llm";
import { CHAT_VIEW, activateChatView } from "./views";
import { CaptureModal } from "./capture";
import { runTriage, undoLastTriage } from "./triage";
import { SearchModal } from "./search";
import { invalidateRulesCache, newtonPool } from "./chat";
import { DistillLoop } from "./distillloop";
import type { ChatSession } from "./sessions";

export default class NewtonPlugin extends Plugin {
  settings: NewtonSettings = DEFAULT_SETTINGS;
  sessions: ChatSession[] = [];
  distillLoop: DistillLoop | null = null;

  async onload(): Promise<void> {
    await this.loadSettings();
    this.addSettingTab(new NewtonSettingTab(this.app, this));

    this.registerView(CHAT_VIEW.type, (leaf) => CHAT_VIEW.factory(leaf, this, this.llm()));

    this.addRibbonIcon("apple", "Newton 对话", () => void activateChatView(this));

    this.addCommand({ id: "chat", name: "打开对话", callback: () => void activateChatView(this) });
    this.addCommand({
      id: "new-chat",
      name: "新对话",
      callback: () => void activateChatView(this).then((v) => v?.newChat()),
    });
    this.addCommand({
      id: "capture",
      name: "快速捕获任务",
      callback: () => new CaptureModal(this.app, this.llm()).open(),
    });
    this.addCommand({
      id: "triage",
      name: "分诊 Inbox（AI 补全属性）",
      callback: () => this.requireLlm(() => void runTriage(this.app, this.llm())),
    });
    this.addCommand({
      id: "undo-triage",
      name: "撤销上次分诊",
      callback: () => void undoLastTriage(this.app),
    });
    this.addCommand({
      id: "search",
      name: "全库搜索",
      callback: () => new SearchModal(this.app, "").open(),
    });
    this.addCommand({
      id: "reload-rules",
      name: "重载 AI 操作规则库",
      callback: () => {
        invalidateRulesCache();
        new Notice("已重载 📋 AI 操作手册 与 AGENTS.md 规则");
      },
    });

    // Siri / 快捷指令 / 外部程序入口：obsidian://newton?capture=TEXT（bullai 为旧名兼容别名）
    const onProto = (params: Record<string, string>) => {
      const capture = typeof params.capture === "string" ? params.capture : "";
      if (capture) {
        new CaptureModal(this.app, this.llm(), decodeURIComponent(capture)).open();
      } else {
        void activateChatView(this);
      }
    };
    this.registerObsidianProtocolHandler("newton", onProto);
    this.registerObsidianProtocolHandler("bullai", onProto);

    // 后台沉淀循环：启动 15s 扫一轮 + 每 30min + 手动命令；仅应用打开时运行（移动端杀后台即停，幂等门防重复写卡）
    // 深层合成独立于浅层开关：同一节拍各自过门（周期 12h + 窗口 ≥2 条新沉淀）
    newtonPool.setCap(this.settings.loopConcurrency);
    this.distillLoop = new DistillLoop(this, this.app);
    const sweep = setTimeout(() => {
      this.distillLoop?.maybeRun("startup");
      this.distillLoop?.maybeSynthesize("startup");
      this.distillLoop?.maybeReport("startup");
    }, 15_000);
    this.register(() => clearTimeout(sweep));
    this.registerInterval(
      window.setInterval(() => {
        this.distillLoop?.maybeRun("interval");
        this.distillLoop?.maybeSynthesize("interval");
        this.distillLoop?.maybeReport("interval");
      }, 30 * 60_000),
    );
    this.addCommand({
      id: "distill-now",
      name: "立即运行沉淀循环",
      callback: () =>
        this.requireLlm(() => {
          this.distillLoop?.maybeRun("command");
          this.distillLoop?.maybeSynthesize("command");
          this.distillLoop?.maybeReport("command");
        }),
    });
  }

  onunload(): void {}

  llm() {
    const cfg: LLMConfig = {
      provider: this.settings.provider,
      baseURL: this.settings.baseURL,
      apiKey: this.settings.apiKey,
      model: this.settings.model,
    };
    const openaiFamily = this.settings.provider !== "anthropic";
    const sttKey = this.settings.sttApiKey || (openaiFamily ? this.settings.apiKey : "");
    // openai 风格可复用对话 Base（同为 /v1 族）；deepseek 风格端点是 /v1/tools/asr，
    // 复用 chat/completions 的 Base 会拼错路径，只能独立配置或走默认域名
    const reuseSttBase = openaiFamily && this.settings.sttStyle === "openai";
    const stt =
      sttKey
        ? {
            baseURL: this.settings.sttBaseURL || (reuseSttBase ? this.settings.baseURL : ""),
            apiKey: sttKey,
            model: this.settings.sttModel,
            style: this.settings.sttStyle,
          }
        : null;
    return { cfg, contextFiles: this.settings.contextFiles, stt };
  }

  private requireLlm(fn: () => void): void {
    if (!this.settings.apiKey || !this.settings.model) {
      new Notice("先在 设置 → Newton 配置 API Key 与模型");
      return;
    }
    fn();
  }

  /** data.json 同时容纳设置与会话；经单一串行队列整写，防并发覆盖与静默失败。 */
  private saveQ: Promise<void> = Promise.resolve();

  async loadSettings(): Promise<void> {
    const data = ((await this.loadData()) as Record<string, unknown>) ?? {};
    const { sessions, ...rest } = data;
    this.sessions = Array.isArray(sessions) ? (sessions as ChatSession[]) : [];
    this.settings = Object.assign({}, DEFAULT_SETTINGS, rest);
  }

  private persist(): Promise<void> {
    this.saveQ = this.saveQ
      .then(() => this.saveData({ ...this.settings, sessions: this.sessions }))
      .catch((e) => console.error("newton save failed:", e));
    return this.saveQ;
  }

  async saveSettings(): Promise<void> {
    await this.persist();
  }

  async saveSessions(): Promise<void> {
    await this.persist();
  }
}
