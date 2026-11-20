import { App, Notice, TFile } from "obsidian";
import { ENUMS, FmPatch, parseFm, setField, setTags, splitFm, validateCard, wikilinkStem, yamlScalar, TASK_OPEN } from "./contract";
import { chat, extractJson } from "./llm";
import { listStems } from "./capture";
import type { NewtonLLM } from "./types";

interface Candidate {
  file: TFile;
  type: string;
  title: string;
}

/** 扫描待分诊卡：开放任务无 area/project、scheduled 会议无 area、inbox clip 无 area。 */
export function scanCandidates(app: App): Candidate[] {
  const out: Candidate[] = [];
  for (const file of app.vault.getMarkdownFiles()) {
    const fm = app.metadataCache.getFileCache(file)?.frontmatter;
    if (!fm) continue;
    const type = String(fm.type ?? "");
    const area = wikilinkStem(fm.area);
    const project = wikilinkStem(fm.project);
    const status = String(fm.status ?? "");
    const hit =
      (type === "task" && TASK_OPEN.includes(status) && !area && !project) ||
      (type === "meeting" && status === "scheduled" && !area) ||
      (type === "note" && String(fm.subtype) === "clip" && status === "inbox" && !area);
    if (hit) out.push({ file, type, title: String(fm.title ?? file.basename) });
  }
  return out;
}

/** 单卡行级手术补全；返回是否发生变更。写后本地校验，失败回滚。 */
export async function applyPatch(app: App, file: TFile, patch: FmPatch): Promise<boolean> {
  const original = await app.vault.read(file);
  const { pre, fm, body } = splitFm(original);
  const parsed = parseFm(fm);
  let lines = fm;
  let changed = false;

  if (patch.area !== undefined && patch.area !== "") {
    lines = setField(lines, "area", yamlScalar(patch.area));
    changed = true;
  }
  if (patch.project !== undefined && patch.project !== "") {
    lines = setField(lines, "project", yamlScalar(patch.project));
    changed = true;
  }
  if (patch.priority !== undefined && ENUMS.task.priority.includes(patch.priority)) {
    const cur = String(parsed.priority ?? "");
    if (!cur || cur === patch.priority) {
      lines = setField(lines, "priority", patch.priority);
      changed = true;
    }
  }
  if (patch.tags !== undefined && patch.tags.length) {
    lines = setTags(lines, patch.tags);
    changed = true;
  }
  if (!changed) return false;

  const nextText = pre.join("\n") + "\n" + lines.join("") + body;
  const nextFm = parseFm(lines);
  const errs = validateCard(file.path, nextFm);
  if (errs.length) {
    new Notice(`跳过 ${file.basename}: ${errs.join("; ")}`);
    return false;
  }
  await app.vault.modify(file, nextText);
  return true;
}

interface TriagePlan extends FmPatch {
  file: string;
}

/** 全流程分诊命令：扫描 → LLM 批量推断 → 校验写入 → 撤销入口。 */
export async function runTriage(app: App, llm: NewtonLLM): Promise<void> {
  const candidates = scanCandidates(app);
  if (!candidates.length) {
    new Notice("无待分诊卡片 ✓");
    return;
  }
  const areas = await listStems(app, "02 Areas");
  const projects = await listStems(app, "03 Projects");
  const sys = `你是 SecondBrain 卡片分诊器。依据卡片标题推断归属。
areas 候选（只能从中选）: ${areas.join(" | ")}
projects 候选（只能从中选，宁缺毋滥）: ${projects.join(" | ")}
输出 JSON 数组，每项: {"file":"路径","area":"[[候选名]]","project":"","priority":"high|medium|low","tags":["基础标签task/meeting","语义标签"]}
无法可靠判断的字段留空串。禁止发明候选之外的值。`;

  const listing = candidates.map((c) => `- ${c.file.path} :: ${c.type} :: ${c.title}`).join("\n");
  let plans: TriagePlan[];
  try {
    const raw = await chat(llm.cfg, sys, [{ role: "user", content: listing }], 4096);
    plans = extractJson<TriagePlan[]>(raw);
  } catch (e) {
    new Notice(`分诊推理失败: ${(e as Error).message}`);
    return;
  }

  const backups: Array<{ file: TFile; text: string }> = [];
  let applied = 0;
  const report: string[] = [];
  for (const plan of plans) {
    const file = app.vault.getAbstractFileByPath(plan.file);
    if (!(file instanceof TFile)) continue;
    const areaStem = wikilinkStem(plan.area);
    const projStem = wikilinkStem(plan.project);
    const validArea = areaStem && areas.includes(areaStem) ? `[[${areaStem}]]` : "";
    const validProject = projStem && projects.includes(projStem) ? `[[${projStem}]]` : "";
    const patch: FmPatch = {
      area: validArea || undefined,
      project: validProject || undefined,
      priority: plan.priority || undefined,
      tags: plan.tags?.length ? plan.tags : undefined,
    };
    const preText = await app.vault.read(file);
    const ok = await applyPatch(app, file, patch);
    if (ok) {
      backups.push({ file, text: preText });
      applied++;
      report.push(`${file.basename}: ${validArea || validProject || ""} ${patch.priority ?? ""} ${(patch.tags ?? []).slice(1).join(",")}`);
    }
  }
  new Notice(`分诊完成: ${applied}/${candidates.length} 张已补全` + (backups.length ? "（命令面板 → Newton: 撤销上次分诊）" : ""));
  if (backups.length) {
    (app as unknown as { sbLastTriageBackup?: typeof backups }).sbLastTriageBackup = backups;
  }
}

export async function undoLastTriage(app: App): Promise<void> {
  const store = app as unknown as { sbLastTriageBackup?: Array<{ file: TFile; text: string }> };
  if (!store.sbLastTriageBackup?.length) {
    new Notice("无可撤销的分诊");
    return;
  }
  for (const b of store.sbLastTriageBackup) {
    try {
      await app.vault.modify(b.file, b.text);
    } catch {
      /* 文件可能已移动，忽略 */
    }
  }
  store.sbLastTriageBackup = undefined;
  new Notice("已撤销上次分诊");
}
