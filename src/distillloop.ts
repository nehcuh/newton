// 后台沉淀循环（编排层）：候选筛选 → 池并行 digest → 写 📌 知识卡 → 清理 → 单次持久化 → 报告。
// 纪律：对话进行中不跑（busy 探针）；打开中的会话不碰；写卡先过契约校验；
// 清理只删确定性垃圾；空 digest 也记指纹防反复重试。循环仅应用打开时运行。
import { App, Notice, TFile } from "obsidian";
import type NewtonPlugin from "./main";
import { newtonPool, isChatBusy, activeChatSessionId } from "./chat";
import { extractDigest, distillCardMarkdown, knowledgeCardPath, isDigestStale, shouldSkipDistill, contentFingerprint, redactSecrets, sessionIdFromSource } from "./digest";
import { classifySession } from "./cleanup";
import { validateCard, localNow, parseFm, splitFm } from "./contract";
import { loadVocab, ensureDir, appendMemoryEntries } from "./actions";
import {
  collectPeriodData,
  journalTargets,
  localDateOf,
  periodDataEmpty,
  periodWindow,
  renderDailyJournal,
  renderReportMarkdown,
  reportFileName,
  reportTargets,
  runInsights,
  validateReportCard,
  type PeriodRange,
} from "./report";
import { buildSynthesisInput, runSynthesis, applyLinks, MAX_INPUT_CARDS, type SynthesisReport } from "./synthesis";
import type { ChatSession } from "./sessions";

export interface DistillReport {
  ranAt: number;
  trigger: "startup" | "interval" | "command";
  distilled: number;
  /** 无要点的会话：digest 已记指纹（防反复重试），不写卡 */
  skippedEmpty: number;
  cleaned: number;
  failed: number;
  /** 记忆挖矿：写入记忆卡的条目数（v0.10.0） */
  memorized: number;
}

/** 候选稳定性门：最后一次更新距今不足 5 分钟视为仍在编辑，跳过。 */
const STABLE_MS = 5 * 60_000;

export class DistillLoop {
  private running = false;
  private synthesizing = false;
  private reporting = false;
  lastReport: DistillReport | null = null;
  lastSynthesis: SynthesisReport | null = null;

  constructor(private plugin: NewtonPlugin, private app: App) {}

  maybeRun(trigger: DistillReport["trigger"]): void {
    if (this.running) return;
    if (!this.plugin.settings.distillEnabled) {
      if (trigger === "command") new Notice("后台沉淀已在设置中关闭", 8000);
      return;
    }
    if (!this.plugin.settings.apiKey || !this.plugin.settings.model) {
      if (trigger === "command") new Notice("沉淀循环：未配置 API Key / 模型", 8000);
      return;
    }
    if (isChatBusy()) {
      if (trigger === "command") new Notice("沉淀循环：对话进行中，稍后自动再试", 8000);
      return;
    }
    void this.run(trigger);
  }

  /** 崩溃恢复：知识卡已创建但 distilledAt 尚未持久化时，从 source 的会话 ID 对账，防重启重复建卡。 */
  private async recoverDistilledMarkers(): Promise<void> {
    const pending = new Map(
      this.plugin.sessions.filter((s) => !s.distilledAt).map((s) => [s.id, s]),
    );
    if (!pending.size) return;
    let recovered = 0;
    for (const f of this.app.vault.getMarkdownFiles()) {
      if (!f.path.startsWith("05 Notes/Knowledge/") || !pending.size) continue;
      try {
        const text = await this.app.vault.read(f);
        const source = String(parseFm(splitFm(text).fm).source ?? "");
        const id = sessionIdFromSource(source);
        if (!id) continue;
        const session = pending.get(id);
        if (!session) continue;
        session.distilledAt = f.stat?.mtime || Date.now();
        session.distilledTo = f.path;
        pending.delete(id);
        recovered++;
      } catch (e) {
        console.warn("newton distill: 恢复标记时读取知识卡失败", f.path, e);
      }
    }
    if (recovered) await this.plugin.saveSessions();
  }

  private candidates(now: number): ChatSession[] {
    const st = this.plugin.settings;
    const openId = activeChatSessionId();
    return this.plugin.sessions
      .filter((x) => {
        if (x.distilledAt) return false; // 已出卡：一会话一卡
        // 有 digest 但内容未变（指纹一致）不重抽；内容已增长则重新进入候选
        if (x.digest && !isDigestStale(x.digest, x.messages)) return false;
        if (x.messages.length < st.distillMinMessages) return false;
        if (now - x.updatedAt < STABLE_MS) return false;
        if (openId && x.id === openId) return false;
        return true;
      })
      .sort((a, b) => b.updatedAt - a.updatedAt)
      .slice(0, Math.max(1, st.distillBatch));
  }

  private async run(trigger: DistillReport["trigger"]): Promise<void> {
    this.running = true;
    const report: DistillReport = { ranAt: Date.now(), trigger, distilled: 0, skippedEmpty: 0, cleaned: 0, failed: 0, memorized: 0 };
    try {
      await this.recoverDistilledMarkers();
      const cands = this.candidates(Date.now());
      const cfg = this.plugin.llm().cfg;
      await Promise.all(
        cands.map((c) =>
          newtonPool.run(`distill:${c.id}`, async () => {
            try {
              const digest = await extractDigest(cfg, c.messages);
              // 写标记前按 id 重取当前对象：digest 在飞期间用户可能打开/续聊该会话，
              // persistSession 会整对象替换数组项，写旧对象 = 标记丢失 = 重复写卡
              const cur = this.plugin.sessions.find((x) => x.id === c.id);
              if (!cur || shouldSkipDistill(cur.digest, cur.distilledAt, cur.messages)) return;
              if (digest && digest.fingerprint !== contentFingerprint(cur.messages)) return; // 内容已变，弃用本轮结果
              // 记忆挖矿（v0.10.0）：digest 顺带提取的个人口径候选 → 脱敏 → 共享写入器；失败不阻塞沉淀主路径
              if (this.plugin.settings.memoryMining && digest?.memory?.length) {
                try {
                  const items = digest.memory.map((m) => ({ label: m.type, content: redactSecrets(m.content).text }));
                  const out = await appendMemoryEntries(this.app, items, localNow().date);
                  report.memorized += out.added;
                  if (out.rejected.length) console.warn("newton distill: 记忆写入被拒", out.rejected);
                } catch (e) {
                  console.warn("newton distill: 记忆挖矿失败", c.id, e);
                }
              }
              if (!digest || !digest.tldr) {
                // 空摘要也记指纹（防反复重试）；后续内容增长会因指纹过期重新进入候选
                cur.digest = digest ?? {
                  extractedAt: Date.now(),
                  fingerprint: contentFingerprint(cur.messages),
                  tldr: "",
                  tags: [],
                };
                report.skippedEmpty++;
                return;
              }
              const { markdown, title } = distillCardMarkdown({
                title: digest.tldr,
                source: `${c.title}（会话 ${c.id}）`,
                digest,
                date: localNow().date,
              });
              // 路径冲突加序号后缀，绝不覆盖已有卡（移动端杀后台后重开的双保险之一）
              let path = knowledgeCardPath(title);
              let n = 2;
              while (this.app.vault.getAbstractFileByPath(path)) {
                path = knowledgeCardPath(`${title} ${n++}`);
              }
              const errs = validateCard(path, parseFm(splitFm(markdown).fm));
              if (errs.length) {
                // 不烧指纹（digest 未写）：目录/契约问题修复后下轮自动重试
                report.failed++;
                console.warn("newton distill: 卡片契约不通过", path, errs);
                return;
              }
              try {
                await this.app.vault.createFolder("05 Notes/Knowledge");
              } catch {
                /* 已存在 */
              }
              await this.app.vault.create(path, markdown);
              // 写卡成功才落标记：失败路径不烧指纹，重试由下轮循环承担
              cur.digest = digest;
              cur.distilledAt = Date.now();
              cur.distilledTo = path;
              report.distilled++;
              // 卡片与标记分属 vault/data.json 两条存储；成功后立即落标记，缩小崩溃重复建卡窗口。
              await this.plugin.saveSessions();
            } catch (e) {
              report.failed++;
              console.warn("newton distill: 候选失败", c.id, e);
            }
          })
        )
      );

      // 批后清理：只删确定性垃圾；打开中的会话不动
      const openId = activeChatSessionId();
      const kept: ChatSession[] = [];
      for (const s of this.plugin.sessions) {
        if (s.id !== openId && classifySession(s).autoDelete) {
          report.cleaned++;
          continue;
        }
        kept.push(s);
      }
      if (report.cleaned) this.plugin.sessions = kept;

      await this.plugin.saveSessions();
      this.lastReport = report;
      if (report.distilled || report.cleaned || report.failed || report.memorized || trigger === "command") {
        const parts = [`沉淀 ${report.distilled} 张知识卡`, `清理 ${report.cleaned} 个会话`];
        if (report.skippedEmpty) parts.push(`${report.skippedEmpty} 个无要点已记指纹`);
        if (report.failed) parts.push(`${report.failed} 个失败`);
        if (report.memorized) parts.push(`记忆 +${report.memorized} 条`);
        new Notice(`Newton 后台沉淀：${parts.join(" · ")}`, 10000);
      }
      console.info("newton distill loop:", report);
    } finally {
      this.running = false;
    }
  }

  /** 深层合成门：开关 + 周期（手动命令不受周期限制）+ 窗口内 ≥2 条新沉淀（无料不烧 lastAt）+ 闲置。 */
  maybeSynthesize(trigger: DistillReport["trigger"]): void {
    if (this.synthesizing) return;
    const st = this.plugin.settings;
    if (!st.synthesisEnabled) {
      if (trigger === "command") new Notice("深层合成已在设置中关闭", 8000);
      return;
    }
    const lastAt = st.synthesisLastAt || 0;
    if (trigger !== "command" && Date.now() - lastAt < st.synthesisIntervalHours * 3_600_000) return;
    const material = this.plugin.sessions.filter((x) => (x.digest?.extractedAt ?? 0) > lastAt);
    if (material.length < 2) {
      if (trigger === "command") {
        const hrs = lastAt ? Math.round((Date.now() - lastAt) / 3_600_000) : 0;
        new Notice(`深层合成：${lastAt ? `距上次 ${hrs} 小时` : "首次运行"}窗口内新沉淀仅 ${material.length} 条（需 ≥2），无事可合成`, 8000);
      }
      return;
    }
    if (!this.plugin.settings.apiKey || !this.plugin.settings.model) return;
    if (isChatBusy()) {
      if (trigger === "command") new Notice("深层合成：对话进行中，稍后自动再试", 8000);
      return;
    }
    void this.synthesize(trigger, lastAt, material);
  }

  private async synthesize(trigger: DistillReport["trigger"], windowFrom: number, material: ChatSession[]): Promise<void> {
    this.synthesizing = true;
    const report: SynthesisReport = {
      ranAt: Date.now(),
      trigger,
      windowFrom,
      digests: material.length,
      linksApplied: 0,
      linksSkipped: 0,
      insights: [],
    };
    try {
      const digests = material
        .sort((a, b) => b.updatedAt - a.updatedAt)
        .slice(0, 20)
        .map((s) => ({ title: s.title, digest: s.digest! }))
        .filter((x) => x.digest.tldr);
      const rows = await loadVocab(this.app);
      const cardRows = rows
        .filter((r) => String(r.fm.type) === "note" && String(r.fm.subtype) === "knowledge" && String(r.fm.archived ?? "") !== "true")
        .sort((a, b) => String(b.fm.updatedAt ?? "").localeCompare(String(a.fm.updatedAt ?? "")))
        .slice(0, MAX_INPUT_CARDS);
      // 只给标题会让模型凭名字猜内容关系；限量读正文摘要，关联与矛盾判断才有证据。
      const cards = await Promise.all(
        cardRows.map(async (r) => {
          const file = this.app.vault.getAbstractFileByPath(r.path);
          return {
            title: r.basename,
            excerpt: file instanceof TFile ? splitFm(await this.app.vault.read(file)).body.slice(0, 1000) : "",
          };
        }),
      );
      const input = buildSynthesisInput(digests, cards);
      const out = await newtonPool.run("synthesis:main", () => runSynthesis(this.plugin.llm().cfg, input));
      const applied = await applyLinks(this.app, out.links);
      report.linksApplied = applied.applied;
      report.linksSkipped = applied.skipped;
      report.insights = out.insights.map((i) => `${i.text}（依据：${i.evidence}）`);
      // lastAt 只在真正跑过后推进——无料跳过不占窗口
      this.plugin.settings.synthesisLastAt = Date.now();
      this.plugin.settings.synthesisInsights = report.insights;
      await this.plugin.saveSettings();
      this.lastSynthesis = report;
      if (report.linksApplied || report.insights.length || report.linksSkipped || trigger === "command") {
        const parts = [`新增 ${report.linksApplied} 条卡关联`, `${report.insights.length} 条洞察`];
        if (report.linksSkipped) parts.push(`${report.linksSkipped} 条跳过`);
        new Notice(`Newton 深层合成：${parts.join(" · ")}（设置里看详情）`, 10000);
      }
      if (applied.details.length) console.info("newton synthesis links:", applied.details.join("\n"));
      console.info("newton synthesis:", report);
    } catch (e) {
      // 失败不推进 lastAt——下轮 30 分钟检查自动重试
      console.warn("newton synthesis failed:", e);
      if (trigger === "command") new Notice(`深层合成失败: ${(e as Error).message}`, 10000);
    } finally {
      this.synthesizing = false;
    }
  }

  /** 周报/月报/日记自动生成门：开关 → 出生门槛（结束在启用前的周期不回填）→ 到期且文件缺失（幂等靠路径确定性）→ 数据非空 → 闲置。
   * 空窗静默跳过（下轮再查，无 LLM 成本）；LLM 失败不建卡——下轮自动重试，窗口期有整周期。 */
  maybeReport(trigger: DistillReport["trigger"]): void {
    if (this.reporting) return;
    const st = this.plugin.settings;
    if (!st.reportAutoEnabled && !st.journalAutoEnabled) {
      if (trigger === "command") new Notice("周报/月报/日记自动生成已在设置中关闭", 8000);
      return;
    }
    // 出生门槛：首次运行记启用时刻——节奏从启用起算，启用前已结束的周期永不生成（用户拍板，不回填历史；日记与周月报共用同一门槛）
    if (!st.reportBirth) {
      st.reportBirth = Date.now();
      void this.plugin.saveSettings();
    }
    const genDay = st.reportWeekGenDay ?? 0;
    const today = localNow().date;
    const birthDay = localDateOf(st.reportBirth);
    const targets: Array<{ range: PeriodRange; offset: number }> = [];
    if (st.reportAutoEnabled) targets.push(...reportTargets(new Date(), genDay));
    if (st.journalAutoEnabled) targets.push(...journalTargets(new Date()));
    const pending = targets
      .map((t) => ({ ...t, win: periodWindow(t.range, t.offset, today, genDay) }))
      .filter((t) => t.win.to >= birthDay)
      .filter((t) => !this.app.vault.getAbstractFileByPath(reportFileName(t.win)));
    if (!pending.length) {
      if (trigger === "command") new Notice("周报/月报/日记：无待生成（均已存在，或周期结束在启用之前）", 8000);
      return;
    }
    if (!st.apiKey || !st.model) {
      // 未配 LLM 也能出报告：数据节确定性渲染，只是没有洞察段
      void this.generateReports(trigger, pending).catch((e) => {
        console.error("newton report: 未处理异常", e);
        new Notice(`Newton 周期报告失败：${(e as Error).message}`, 10000);
      });
      return;
    }
    if (isChatBusy()) {
      if (trigger === "command") new Notice("周报/月报/日记：对话进行中，稍后自动再试", 8000);
      return;
    }
    void this.generateReports(trigger, pending).catch((e) => {
      console.error("newton report: 未处理异常", e);
      new Notice(`Newton 周期报告失败：${(e as Error).message}`, 10000);
    });
  }

  private async generateReports(
    trigger: DistillReport["trigger"],
    pending: Array<{ range: PeriodRange; offset: number; win: ReturnType<typeof periodWindow> }>,
  ): Promise<void> {
    this.reporting = true;
    const generated: string[] = [];
    const noData: string[] = [];
    let failed = 0;
    try {
      const rows = await loadVocab(this.app);
      const st = this.plugin.settings;
      for (const t of pending) {
        const path = reportFileName(t.win);
        if (this.app.vault.getAbstractFileByPath(path)) continue; // 在飞期间可能已生成
        const data = collectPeriodData(rows, t.win);
        if (periodDataEmpty(data, t.range)) {
          noData.push(t.win.title);
          console.info(`newton report: ${t.win.title} 窗口无内容，跳过`);
          continue;
        }
        let insights: string[] = [];
        if (st.apiKey && st.model) {
          try {
            insights = await newtonPool.run(`report:${t.win.label}`, () => runInsights(this.plugin.llm().cfg, t.win, data));
          } catch (e) {
            // 洞察失败不建卡：半份报告落盘会因幂等门永远缺洞察，宁可下轮重试
            failed++;
            console.warn("newton report: 洞察生成失败，本轮跳过", t.win.title, e);
            continue;
          }
        }
        const markdown = t.range === "day"
          ? renderDailyJournal(t.win, data, insights, localNow().date)
          : renderReportMarkdown(t.win, data, insights, localNow().date);
        const errs = validateReportCard(path, markdown);
        if (errs.length) {
          failed++;
          console.warn("newton report: 卡片契约不通过", path, errs);
          continue;
        }
        await ensureDir(this.app, path);
        await this.app.vault.create(path, markdown);
        generated.push(`${t.range === "day" ? "📅" : "📊"} ${t.win.title}`);
      }
      if (generated.length) {
        st.reportLastAt = Date.now();
        st.reportLastTitles = generated;
        await this.plugin.saveSettings();
        new Notice(`Newton 周期报告：已生成 ${generated.join("、")}`, 10000);
      } else if (trigger === "command") {
        const parts: string[] = [];
        if (noData.length) parts.push(`${noData.join("、")}窗口无内容`);
        if (failed) parts.push(`${failed} 个生成失败（详见控制台）`);
        new Notice(`Newton 周期报告：本轮未生成${parts.length ? `——${parts.join("；")}` : ""}`, 10000);
      }
      console.info("newton report:", { generated, noData, failed, trigger });
    } finally {
      this.reporting = false;
    }
  }
}
