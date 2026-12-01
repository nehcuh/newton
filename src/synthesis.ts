// 深层合成：跨会话关联 + 洞察（与浅层沉淀互补——浅层一会话一卡，合成层看窗口期的整体）。
// 输入：窗口期会话 digest + 库内知识卡清单；输出两类：
//   links（自动写入）：往知识卡「## 关联」节行级追加 wikilink（目标必须存在、去重、上限）
//   insights（只报告）：反复主题/卡间重合/升格信号——推测性产物绝不自动建卡，报告给用户定夺
// 纪律：modify 必传真 TFile（v0.6.7 教训）；落卡文本过脱敏；宁缺勿滥。
import type { VaultApi } from "./actions";
import { chat, type LLMConfig } from "./llm";
import { redactSecrets, type SessionDigestData } from "./digest";

export interface SynthesisLink {
  card: string;
  target: string;
  why: string;
}

export interface SynthesisOutput {
  links: SynthesisLink[];
  insights: { text: string; evidence: string }[];
}

export interface SynthesisReport {
  ranAt: number;
  trigger: "startup" | "interval" | "command";
  windowFrom: number;
  digests: number;
  linksApplied: number;
  linksSkipped: number;
  insights: string[];
}

const MAX_LINKS = 5;
const MAX_INSIGHTS = 5;
const MAX_INPUT_DIGESTS = 20;
export const MAX_INPUT_CARDS = 50;
/** 单轮最多写入的关联数——首跑面对全量历史时的批量熔断。 */
const APPLY_CAP = 10;

export const SYNTHESIS_SYSTEM_PROMPT = `你是知识库的深层合成器，看的是多轮对话沉淀与知识卡的整体，找单轮看不到的关联与模式。只输出一行 JSON（不要围栏、不要解释）:
{"links":[{"card":"卡A标题","target":"卡B标题","why":"≤40字关联理由"}],"insights":[{"text":"≤60字洞察","evidence":"≤40字依据（引用哪些会话/卡片）"}]}

links：card 与 target 都必须逐字取自「知识卡清单」的卡名（会话沉淀只用来发现关联，不能作为 link 端点）；每张卡最多被链 2 次；同向重复（A→B 与 B→A）只提一条。
关联必须以清单中给出的正文摘要为证据，不得仅凭标题相似推断双方结论相同。内容重合时说明具体共同点；结论冲突时用「可能冲突，需人工核对」等中性理由，不得编造双方观点。摘要不足以判断就不要建 link。
insights 抓三类：多轮对话反复出现的主题；知识卡之间的重合或矛盾（建议合并/对齐）；值得升格为项目的信号。洞察是推测，必须有证据。
没有值得报告的就返回空: {"links":[],"insights":[]}。宁缺勿滥，各最多 5 条。
只输出 JSON 对象本身`;

export function buildSynthesisInput(
  digests: Array<{ title: string; digest: SessionDigestData }>,
  cards: Array<{ title: string; excerpt: string }>,
): string {
  const lines: string[] = ["## 近期会话沉淀"];
  const ds = digests.slice(0, MAX_INPUT_DIGESTS);
  for (const d of ds) {
    const bullets = (d.digest.bullets ?? []).join("；");
    lines.push(`- ${d.title}：${d.digest.tldr}${d.digest.tags.length ? `（${d.digest.tags.join("/")}）` : ""}${bullets ? `｜${bullets}` : ""}`);
  }
  if (!ds.length) lines.push("-（无）");
  lines.push("", "## 知识卡清单（标题 + 正文摘要；关联判断必须以摘要为证据）");
  const cs = cards.slice(0, MAX_INPUT_CARDS);
  for (const c of cs) {
    const title = scrub(redactSecrets(c.title).text, 80);
    const excerpt = scrub(redactSecrets(c.excerpt).text, 800) || "（无正文摘要，不足以判断内容关系）";
    lines.push(`- ${title}：${excerpt}`);
  }
  if (!cs.length) lines.push("-（无）");
  if (cards.length > MAX_INPUT_CARDS) lines.push(`…共${cards.length}张`);
  return lines.join("\n");
}

function scrub(s: unknown, cap: number): string {
  return String(s ?? "")
    .replace(/[\[\]\r\n]/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, cap);
}

export function parseSynthesisJson(raw: string): SynthesisOutput {
  let text = (raw || "").trim();
  const fence = text.match(/```(?:json)?\s*([\s\S]*?)```/i);
  if (fence) text = fence[1].trim();
  const start = text.indexOf("{");
  const end = text.lastIndexOf("}");
  if (start < 0 || end <= start) return { links: [], insights: [] };
  try {
    const obj = JSON.parse(text.slice(start, end + 1)) as { links?: unknown; insights?: unknown };
    const perCard = new Map<string, number>();
    const seenPair = new Set<string>();
    const links: SynthesisLink[] = [];
    for (const item of Array.isArray(obj.links) ? (obj.links as unknown[]) : []) {
      if (links.length >= MAX_LINKS) break;
      const o = (item ?? {}) as Record<string, unknown>;
      const card = scrub(o.card, 60);
      const target = scrub(o.target, 60);
      if (!card || !target || card === target) continue;
      const pair = [card, target].sort().join("⇋");
      if (seenPair.has(pair)) continue;
      if ((perCard.get(card) ?? 0) >= 2 || (perCard.get(target) ?? 0) >= 2) continue;
      seenPair.add(pair);
      perCard.set(card, (perCard.get(card) ?? 0) + 1);
      perCard.set(target, (perCard.get(target) ?? 0) + 1);
      links.push({ card, target, why: scrub(redactSecrets(scrub(o.why, 80)).text, 60) });
    }
    const insights: { text: string; evidence: string }[] = [];
    for (const item of Array.isArray(obj.insights) ? (obj.insights as unknown[]) : []) {
      if (insights.length >= MAX_INSIGHTS) break;
      const o = (item ?? {}) as Record<string, unknown>;
      const text = scrub(redactSecrets(scrub(o.text, 100)).text, 80);
      if (!text) continue;
      insights.push({ text, evidence: scrub(redactSecrets(scrub(o.evidence, 80)).text, 60) });
    }
    return { links, insights };
  } catch {
    return { links: [], insights: [] };
  }
}

export async function runSynthesis(cfg: LLMConfig, input: string): Promise<SynthesisOutput> {
  const raw = await chat(cfg, SYNTHESIS_SYSTEM_PROMPT, [{ role: "user", content: input }], 1500);
  return parseSynthesisJson(raw);
}

function stemOf(name: string): string {
  return name.split("/").pop()?.replace(/\.md$/, "").trim() ?? "";
}

/** 行级追加关联：无「## 关联」节则尾部新建，有则插到该节末尾（下一个 ## 前）。目标已出现则跳过。
 * 节头匹配锚定整行（`^## 关联$`），防「## 关联笔记」等近似标题误插。 */
export function appendLinkLine(content: string, targetStem: string, why: string): string | null {
  if (content.includes(`[[${targetStem}`) || content.includes(`|${targetStem}]]`)) return null;
  const line = `- [[${targetStem}]] — ${why}`;
  const body = content.replace(/\s+$/, "");
  const hdr = /^## 关联[ \t]*$/m.exec(body);
  if (!hdr) return `${body}\n\n## 关联\n\n${line}\n`;
  const rest = body.slice(hdr.index + hdr[0].length);
  const next = rest.search(/^## /m);
  const insertAt = next < 0 ? body.length : hdr.index + hdr[0].length + next;
  return body.slice(0, insertAt).replace(/\s+$/, "") + `\n\n${line}\n\n` + (next < 0 ? "" : body.slice(insertAt));
}

/** 执行 links：解析双方卡（须存在、stem 唯一且互异）→ 直接用枚举到的真 TFile 读改 → 去重 → 行级追加。返回明细供报告。 */
export async function applyLinks(
  app: VaultApi,
  links: SynthesisLink[],
): Promise<{ applied: number; skipped: number; details: string[] }> {
  const out = { applied: 0, skipped: 0, details: [] as string[] };
  // stem → 文件；同名多张记 null（无法唯一定位，宁可不写）——存的即 getMarkdownFiles 枚举对象（真 TFile，v0.6.7 纪律）
  const byStem = new Map<string, { path: string; basename: string } | null>();
  for (const f of app.vault.getMarkdownFiles()) {
    const b = stemOf(f.basename);
    if (byStem.has(b)) byStem.set(b, null);
    else byStem.set(b, f);
  }
  const resolve = (name: string) => byStem.get(name.trim()) ?? byStem.get(stemOf(name));
  const touched = new Set<string>();
  for (const l of links) {
    if (out.applied >= APPLY_CAP) {
      out.skipped++;
      out.details.push(`超出单轮上限: ${l.card} ⇋ ${l.target}`);
      continue;
    }
    const cardF = resolve(l.card);
    const targetF = resolve(l.target);
    if (!cardF || !targetF || cardF.path === targetF.path) {
      out.skipped++;
      out.details.push(`卡不存在或同名多张，未写入: ${l.card} / ${l.target}`);
      continue;
    }
    // 每张卡每轮只追加一条——多条链接改同一文件会互相覆盖读到的旧内容
    if (touched.has(cardF.path)) {
      out.skipped++;
      out.details.push(`同卡多链本轮只取首条: ${l.card}`);
      continue;
    }
    const next = appendLinkLine(await app.vault.read(cardF), stemOf(targetF.basename), l.why);
    if (next === null) {
      out.skipped++;
      out.details.push(`关联已存在: ${l.card} ⇋ ${targetF.basename}`);
      continue;
    }
    await app.vault.modify(cardF, next);
    touched.add(cardF.path);
    out.applied++;
    out.details.push(`${cardF.basename} ⇋ ${targetF.basename} — ${l.why}`);
  }
  return out;
}
