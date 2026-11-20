import { App, Modal, Notice, TFile } from "obsidian";
import { setLucideIcon } from "./icons";
import { newTaskContent, taskFileName } from "./contract";
import { chat, extractJson } from "./llm";
import { startDictation, type Dictation } from "./voice";
import type { NewtonLLM } from "./types";

/** 快速捕获弹窗：标题 → 契约化任务卡；可选语音；可选 AI 即时补全。 */
export class CaptureModal extends Modal {
  private prefilled: string;

  constructor(app: App, private llm: NewtonLLM | null, prefilled = "") {
    super(app);
    this.prefilled = prefilled;
  }

  onOpen(): void {
    const { contentEl } = this;
    contentEl.addClass("sb-ai-capture");
    contentEl.createEl("h3", { text: "⚡ 快速捕获" });

    const input = contentEl.createEl("input", { type: "text", placeholder: "要记的事…（属性交给 AI 分诊）" });
    input.value = this.prefilled;

    const row = contentEl.createDiv("sb-ai-capture-row");
    const micBtn = row.createEl("button", { cls: "sb-ai-icon-btn", attr: { "aria-label": "语音输入" } });
    setLucideIcon(micBtn, "mic");
    const goBtn = row.createEl("button", { text: "捕获", cls: "mod-cta" });
    const status = contentEl.createEl("p", { cls: "sb-ai-capture-status" });

    let dictation: Dictation | null = null;
    let starting = false;
    micBtn.onclick = async () => {
      if (starting) return;
      if (dictation) {
        setLucideIcon(micBtn, "loader");
        try {
          const text = await dictation.stop();
          if (text) input.value += (input.value ? " " : "") + text;
        } catch (e) {
          status.setText((e as Error).message);
        }
        dictation = null;
        setLucideIcon(micBtn, "mic");
        input.focus();
        return;
      }
      starting = true;
      try {
        dictation = await startDictation(this.llm?.stt ?? null, input);
        setLucideIcon(micBtn, "square");
        status.setText("聆听中…再点一次结束");
      } catch (e) {
        status.setText((e as Error).message);
      } finally {
        starting = false;
      }
    };

    const submit = async () => {
      const title = input.value.trim();
      if (!title) return;
      goBtn.disabled = true;
      status.setText("落卡…");
      try {
        const path = taskFileName(title);
        const existed = this.app.vault.getAbstractFileByPath(path);
        if (existed instanceof TFile) throw new Error("同名卡已存在（今日）");
        await this.app.vault.create(path, newTaskContent(title));
        new Notice(`已捕获 → ${path}`);
        this.close();
        if (this.llm) void this.enrichQuietly(path, title);
      } catch (e) {
        status.setText(`失败: ${(e as Error).message}`);
        goBtn.disabled = false;
      }
    };
    goBtn.onclick = () => void submit();
    input.addEventListener("keydown", (e) => {
      if (e.key === "Enter") void submit();
    });
    setTimeout(() => input.focus(), 50);
  }

  /** 捕获后 AI 静默补全（Notice 反馈，弹窗已关）。失败不阻塞。 */
  private async enrichQuietly(path: string, title: string): Promise<void> {
    if (!this.llm) return;
    try {
      const areas = await listStems(this.app, "02 Areas");
      const projects = await listStems(this.app, "03 Projects");
      const sys = `你是卡片分诊器。从任务标题推断归属。areas 候选: ${areas.join(" | ")}；projects 候选: ${projects.join(" | ")}。
只输出 JSON: {"area":"[[候选名]]或空串","project":"[[候选名]]或空串","priority":"high|medium|low","tags":["task","语义标签"]}。禁止发明不在候选中的值。`;
      const out = extractJson<{ area: string; project: string; priority: string; tags: string[] }>(
        await chat(this.llm.cfg, sys, [{ role: "user", content: title }])
      );
      const file = this.app.vault.getAbstractFileByPath(path);
      if (!(file instanceof TFile)) return;
      const stemOf = (v: string) => v.replace(/[[\]]/g, "").split("/").pop() ?? "";
      const { applyPatch } = await import("./triage");
      const changed = await applyPatch(this.app, file, {
        area: areas.includes(stemOf(out.area)) ? `[[${stemOf(out.area)}]]` : undefined,
        project: projects.includes(stemOf(out.project)) ? `[[${stemOf(out.project)}]]` : undefined,
        priority: ["high", "medium", "low"].includes(out.priority) ? out.priority : undefined,
        tags: Array.isArray(out.tags) && out.tags.length ? out.tags : undefined,
      });
      new Notice(changed ? `AI 已补全: ${stemOf(out.area) || stemOf(out.project)} ${out.priority}` : "AI 无足够把握，留待分诊");
    } catch {
      new Notice("AI 补全未执行（可稍后 分诊）");
    }
  }
}

export async function listStems(app: App, root: string): Promise<string[]> {
  const out: string[] = [];
  for (const f of app.vault.getMarkdownFiles()) {
    if (f.path.startsWith(root + "/")) out.push(f.basename);
  }
  return out;
}
