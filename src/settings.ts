import { App, PluginSettingTab, Setting } from "obsidian";
import { DEFAULT_TASK_BUDGET } from "./loopstate";
import { relTime } from "./sessions";
import { newtonPool } from "./chat";
import type NewtonPlugin from "./main";

export interface NewtonSettings {
  provider: "anthropic" | "openai" | "openai-responses";
  baseURL: string;
  apiKey: string;
  model: string;
  contextFiles: number;
  systemPrompt: string;
  userPrompt: string;
  sttStyle: "openai" | "deepseek";
  sttBaseURL: string;
  sttApiKey: string;
  sttModel: string;
  /** 长任务预算窗：轮数上限与墙钟分钟数（断路后只能显式续跑） */
  taskMaxRuns: number;
  taskWallClockMin: number;
  /** 后台沉淀循环：总开关 / 候选最少消息数 / 每批处理数 / 并发槽 */
  distillEnabled: boolean;
  distillMinMessages: number;
  distillBatch: number;
  /** 沉淀循环顺带挖记忆（个人口径/纠正/偏好 → 📋 记忆卡） */
  memoryMining: boolean;
  loopConcurrency: number;
  /** 深层合成循环：跨会话关联+洞察（12h 级），上次执行时间与洞察报告持久化 */
  synthesisEnabled: boolean;
  synthesisIntervalHours: number;
  synthesisLastAt: number;
  synthesisInsights: string[];
  /** 周报/月报自动生成：默认开；生成日（0=周日/5=周五/6=周六）；启用时刻（出生门槛，不回填此前周期）；上次生成持久化（幂等靠文件存在性） */
  reportAutoEnabled: boolean;
  reportWeekGenDay: 0 | 5 | 6;
  reportBirth: number;
  /** 自动日记（每天 21:00 后出当天，次日补昨天；与周月报共用出生门槛） */
  journalAutoEnabled: boolean;
  reportLastAt: number;
  reportLastTitles: string[];
}

export const DEFAULT_SETTINGS: NewtonSettings = {
  provider: "anthropic",
  baseURL: "",
  apiKey: "",
  model: "claude-sonnet-4-6",
  contextFiles: 8,
  systemPrompt: "",
  userPrompt: "",
  sttStyle: "openai",
  sttBaseURL: "",
  sttApiKey: "",
  sttModel: "whisper-1",
  taskMaxRuns: DEFAULT_TASK_BUDGET.maxRuns,
  taskWallClockMin: DEFAULT_TASK_BUDGET.wallClockMin,
  distillEnabled: true,
  distillMinMessages: 6,
  distillBatch: 5,
  memoryMining: true,
  loopConcurrency: 3,
  synthesisEnabled: true,
  synthesisIntervalHours: 12,
  synthesisLastAt: 0,
  synthesisInsights: [],
  reportAutoEnabled: true,
  reportWeekGenDay: 0,
  reportBirth: 0,
  journalAutoEnabled: true,
  reportLastAt: 0,
  reportLastTitles: [],
};

export class NewtonSettingTab extends PluginSettingTab {
  plugin: NewtonPlugin;

  constructor(app: App, plugin: NewtonPlugin) {
    super(app, plugin);
    this.plugin = plugin;
  }

  display(): void {
    const { containerEl } = this;
    containerEl.empty();
    containerEl.createEl("h2", { text: "Newton（牛顿）— SecondBrain 智能中枢" });

    new Setting(containerEl).setName("协议").setDesc("Anthropic 官方 API、OpenAI 兼容端点或 Responses API").addDropdown((d) =>
      d
        .addOption("anthropic", "Anthropic Messages API")
        .addOption("openai", "OpenAI 兼容 (chat/completions)")
        .addOption("openai-responses", "OpenAI Responses API (/responses)")
        .setValue(this.plugin.settings.provider)
        .onChange(async (v) => {
          this.plugin.settings.provider = v as NewtonSettings["provider"];
          this.plugin.settings.model = v === "anthropic" ? "claude-sonnet-4-6" : "";
          await this.plugin.saveSettings();
          this.display();
        })
    );

    new Setting(containerEl).setName("Base URL").setDesc("留空用官方默认；兼容端点填到 /v1 为止（DeepSeek Responses 填 https://api.deepseek.com）").addText((t) =>
      t.setPlaceholder("https://api.anthropic.com").setValue(this.plugin.settings.baseURL).onChange(async (v) => {
        this.plugin.settings.baseURL = v.trim();
        await this.plugin.saveSettings();
      })
    );

    new Setting(containerEl).setName("API Key").setDesc("仅存本机 .obsidian/plugins/newton/data.json（已加入 .gitignore）").addText((t) => {
      t.inputEl.type = "password";
      t.setValue(this.plugin.settings.apiKey).onChange(async (v) => {
        this.plugin.settings.apiKey = v.trim();
        await this.plugin.saveSettings();
      });
    });

    new Setting(containerEl).setName("模型").setDesc("如 claude-sonnet-4-6 / glm-4.6 / gpt-4o").addText((t) =>
      t.setValue(this.plugin.settings.model).onChange(async (v) => {
        this.plugin.settings.model = v.trim();
        await this.plugin.saveSettings();
      })
    );

    new Setting(containerEl).setName("对话上下文文件数").setDesc("每次提问自动附带的最相关卡片数").addText((t) =>
      t.setValue(String(this.plugin.settings.contextFiles)).onChange(async (v) => {
        const n = parseInt(v, 10);
        if (n > 0 && n <= 30) {
          this.plugin.settings.contextFiles = n;
          await this.plugin.saveSettings();
        }
      })
    );

    new Setting(containerEl).setName("自定义系统提示").setDesc("附加在 Newton 默认系统提示之后，每轮生效（角色设定、回答风格、特殊指令）").addTextArea((t) => {
      t.inputEl.rows = 3;
      t.setPlaceholder("例如：回答尽量简短；默认用中文；涉及投资时附风险提示…");
      t.setValue(this.plugin.settings.systemPrompt).onChange(async (v) => {
        this.plugin.settings.systemPrompt = v;
        await this.plugin.saveSettings();
      });
    });

    new Setting(containerEl).setName("用户背景").setDesc("告诉 Newton 你是谁（职业、偏好、常用场景），每轮作为上下文注入（相当于 Custom Instructions 的 about you）").addTextArea((t) => {
      t.inputEl.rows = 3;
      t.setPlaceholder("例如：我是产品经理，关注 AI 与隐私；偏好要点式回答…");
      t.setValue(this.plugin.settings.userPrompt).onChange(async (v) => {
        this.plugin.settings.userPrompt = v;
        await this.plugin.saveSettings();
      });
    });

    containerEl.createEl("h3", { text: "语音转写（可选）— 未配置时 Mac 自动用系统听写，iPad 用键盘听写键" });
    new Setting(containerEl).setName("接口风格").setDesc("openai：/audio/transcriptions（model+language+file）；deepseek：/v1/tools/asr（仅 file，语种自动检测，录音转 16 位 PCM WAV）").addDropdown((d) =>
      d
        .addOption("openai", "OpenAI 兼容 (whisper 系)")
        .addOption("deepseek", "DeepSeek (/v1/tools/asr)")
        .setValue(this.plugin.settings.sttStyle)
        .onChange(async (v) => {
          this.plugin.settings.sttStyle = v as "openai" | "deepseek";
          await this.plugin.saveSettings();
          this.display();
        })
    );
    new Setting(containerEl).setName("转写 Base URL").setDesc("留空用风格默认（openai → api.openai.com/v1，deepseek → api.deepseek.com）；对话协议为 openai 系时留空即复用上面的 Base URL").addText((t) =>
      t.setPlaceholder(this.plugin.settings.sttStyle === "deepseek" ? "https://api.deepseek.com" : "https://api.openai.com/v1").setValue(this.plugin.settings.sttBaseURL).onChange(async (v) => {
        this.plugin.settings.sttBaseURL = v.trim();
        await this.plugin.saveSettings();
      })
    );
    new Setting(containerEl).setName("转写 API Key").setDesc("留空且对话协议为 openai 系时复用上面的 Key").addText((t) => {
      t.inputEl.type = "password";
      t.setValue(this.plugin.settings.sttApiKey).onChange(async (v) => {
        this.plugin.settings.sttApiKey = v.trim();
        await this.plugin.saveSettings();
      });
    });
    new Setting(containerEl).setName("转写模型").setDesc("如 whisper-1 / gpt-4o-mini-transcribe（openai 风格用；deepseek 风格无此参数，忽略）").addText((t) =>
      t.setValue(this.plugin.settings.sttModel).onChange(async (v) => {
        this.plugin.settings.sttModel = v.trim() || "whisper-1";
        await this.plugin.saveSettings();
      })
    );

    containerEl.createEl("h3", { text: "后台沉淀与长任务" });
    new Setting(containerEl)
      .setName("后台沉淀循环")
      .setDesc("应用打开期间：启动 15 秒后扫一轮，此后每 30 分钟。对足够长且已稳定的会话抽取要点、写成 05 Notes/Knowledge/ 的 📌 知识卡（自动脱敏、契约校验），并清理空会话；对话进行中自动让路")
      .addToggle((t) =>
        t.setValue(this.plugin.settings.distillEnabled).onChange(async (v) => {
          this.plugin.settings.distillEnabled = v;
          await this.plugin.saveSettings();
        })
      );
    new Setting(containerEl).setName("沉淀门槛（消息数）").setDesc("少于该消息数的会话不进入沉淀候选").addText((t) =>
      t.setValue(String(this.plugin.settings.distillMinMessages)).onChange(async (v) => {
        const n = parseInt(v, 10);
        if (n >= 2 && n <= 100) {
          this.plugin.settings.distillMinMessages = n;
          await this.plugin.saveSettings();
        }
      })
    );
    new Setting(containerEl).setName("每批处理数").setDesc("每轮循环最多沉淀的会话数（1–10）").addText((t) =>
      t.setValue(String(this.plugin.settings.distillBatch)).onChange(async (v) => {
        const n = parseInt(v, 10);
        if (n >= 1 && n <= 10) {
          this.plugin.settings.distillBatch = n;
          await this.plugin.saveSettings();
        }
      })
    );
    new Setting(containerEl).setName("沉淀挖记忆").setDesc("沉淀会话时顺带提取个人口径/纠正/偏好，写入 📋 记忆卡（全局与类型记忆，对话中按需加载）").addToggle((t) =>
      t.setValue(this.plugin.settings.memoryMining).onChange(async (v) => {
        this.plugin.settings.memoryMining = v;
        await this.plugin.saveSettings();
      }),
    );
    new Setting(containerEl).setName("并发数").setDesc("查询与沉淀共用的并发槽（1–8）").addText((t) =>
      t.setValue(String(this.plugin.settings.loopConcurrency)).onChange(async (v) => {
        const n = parseInt(v, 10);
        if (n >= 1 && n <= 8) {
          this.plugin.settings.loopConcurrency = n;
          newtonPool.setCap(n);
          await this.plugin.saveSettings();
        }
      })
    );
    new Setting(containerEl).setName("长任务轮数上限").setDesc("sb-plan 长任务单次预算窗最多执行轮数；用尽后停止并列出未完成步骤，可显式续跑").addText((t) =>
      t.setValue(String(this.plugin.settings.taskMaxRuns)).onChange(async (v) => {
        const n = parseInt(v, 10);
        if (n >= 1 && n <= 100) {
          this.plugin.settings.taskMaxRuns = n;
          await this.plugin.saveSettings();
        }
      })
    );
    new Setting(containerEl).setName("长任务时间预算（分钟）").setDesc("单次预算窗的墙钟上限（1–120）").addText((t) =>
      t.setValue(String(this.plugin.settings.taskWallClockMin)).onChange(async (v) => {
        const n = parseInt(v, 10);
        if (n >= 1 && n <= 120) {
          this.plugin.settings.taskWallClockMin = n;
          await this.plugin.saveSettings();
        }
      })
    );
    const rep = this.plugin.distillLoop?.lastReport;
    if (rep) {
      containerEl.createEl("p", {
        text: `上次循环（${relTime(rep.ranAt)}，${rep.trigger === "command" ? "手动" : rep.trigger === "startup" ? "启动" : "定时"}）：沉淀 ${rep.distilled} 张知识卡 · 清理 ${rep.cleaned} 个会话 · 无要点 ${rep.skippedEmpty} · 失败 ${rep.failed}`,
        cls: "setting-item-description",
      });
    }

    new Setting(containerEl)
      .setName("深层合成循环")
      .setDesc("每 12 小时（可调，手动命令不受周期限制）对窗口期会话沉淀与知识卡做跨会话合成：发现的卡间关联自动写入「## 关联」节（行级追加、去重）；洞察只报告不建卡——反复主题、卡间重合、升格信号，见下方报告")
      .addToggle((t) =>
        t.setValue(this.plugin.settings.synthesisEnabled).onChange(async (v) => {
          this.plugin.settings.synthesisEnabled = v;
          await this.plugin.saveSettings();
        })
      );
    new Setting(containerEl).setName("合成周期（小时）").setDesc("距上次合成超过该时长且窗口内有 ≥2 条新沉淀时触发（6–48）").addText((t) =>
      t.setValue(String(this.plugin.settings.synthesisIntervalHours)).onChange(async (v) => {
        const n = parseInt(v, 10);
        if (n >= 6 && n <= 48) {
          this.plugin.settings.synthesisIntervalHours = n;
          await this.plugin.saveSettings();
        }
      })
    );
    const st = this.plugin.settings;
    if (st.synthesisLastAt) {
      containerEl.createEl("p", {
        text: `上次深层合成：${relTime(st.synthesisLastAt)}${st.synthesisInsights.length ? " · 洞察：" : " · 无洞察"}`,
        cls: "setting-item-description",
      });
      for (const ins of st.synthesisInsights) {
        containerEl.createEl("p", { text: `💡 ${ins}`, cls: "setting-item-description" });
      }
    }

    new Setting(containerEl)
      .setName("自动生成周报/月报")
      .setDesc("生成日 20:00 后自动生成本周期周报（默认周日=周一–周日整周，可在下方改生成日）、月末最后一天 20:00 后生成本月月报（05 Notes/Journal/，数据从库内卡片真实聚合，AI 只写洞察段）；错过的下次打开时补上一期；只从启用时刻起出报告，不回填历史；报告文件已存在则跳过")
      .addToggle((t) =>
        t.setValue(this.plugin.settings.reportAutoEnabled).onChange(async (v) => {
          this.plugin.settings.reportAutoEnabled = v;
          await this.plugin.saveSettings();
        })
      );
    new Setting(containerEl).setName("周报生成日").setDesc("周报在哪天生成：周期 = 止于该日的往前 7 天（周日=周一至周日整周；周五=上周六至本周五）").addDropdown((d) =>
      d
        .addOption("0", "周日（默认）")
        .addOption("5", "周五")
        .addOption("6", "周六")
        .setValue(String(st.reportWeekGenDay))
        .onChange(async (v) => {
          st.reportWeekGenDay = Number(v) as NewtonSettings["reportWeekGenDay"];
          await this.plugin.saveSettings();
        })
    );
    new Setting(containerEl)
      .setName("自动日记")
      .setDesc("每天 21:00 后自动生成当天日记（05 Notes/Journal/Daily/，自动关联当天的到期/完成/新建任务、会议、打卡、笔记、投入，留「今日思考/明日计划」手写节）；当天没打开的次日补昨天，更早不追；日记卡已存在则跳过（不覆盖手写内容）；当天库内无任何动静则不生成空日记")
      .addToggle((t) =>
        t.setValue(this.plugin.settings.journalAutoEnabled).onChange(async (v) => {
          this.plugin.settings.journalAutoEnabled = v;
          await this.plugin.saveSettings();
        })
      );
    if (st.reportLastAt) {
      containerEl.createEl("p", {
        text: `上次生成报告（${relTime(st.reportLastAt)}）：${st.reportLastTitles.join(" · ") || "无"}`,
        cls: "setting-item-description",
      });
    }

    containerEl.createEl("p", {
      text: "Siri/快捷指令捕获：obsidian://newton?capture=要记的事（旧 bullai 协议仍兼容）",
      cls: "setting-item-description",
    });
  }
}
