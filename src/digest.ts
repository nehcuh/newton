// 会话沉淀（移植自 cmspark ThreadDigest + distill，合并裁剪）：
// digest = 短索引（tldr+tags+bullets，LLM 抽取）；distill = 生成 📌 knowledge 卡 Markdown。
// 脱敏红线：任何落卡文本先过 redactSecrets（PEM 优先，再 token 形状）。
import { chat, type ChatMessage, type LLMConfig } from "./llm";

export interface SessionDigestData {
  extractedAt: number;
  /** `${messages.length}:${lastTs}` —— 内容指纹，防重复抽取 */
  fingerprint: string;
  tldr: string;
  tags: string[];
  bullets?: string[];
  /** 记忆候选（v0.10.0）：用户个人口径/纠正/偏好，沉淀循环写入记忆卡。 */
  memory?: Array<{ type: string; content: string }>;
}

const MAX_TAGS = 8;
const MAX_TAG_LEN = 24;
const MAX_TLDR = 120;
const MAX_BULLET = 80;
const MAX_BULLETS = 5;
const PER_MSG_CAP = 600;
const CHAR_BUDGET = 6000;

/** PEM 优先：缺 END 时吃到文末，防止 BEGIN-only 变体漏出密钥体。 */
const PEM_BODY_RE =
  /-----BEGIN (?:RSA |DSA |OPENSSH |EC |ENCRYPTED |PGP )?PRIVATE KEY-----[\s\S]*?(?:-----END (?:RSA |DSA |OPENSSH |EC |ENCRYPTED |PGP )?PRIVATE KEY-----|$)/gi;

const SENSITIVE_TOKEN_RE =
  /(?:sk-[a-zA-Z0-9_-]{8,}|ghp_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|xox[baprs]-[A-Za-z0-9-]{8,}|AKIA[A-Z0-9]{16}|AIza[A-Za-z0-9_-]{30,}|glpat-[A-Za-z0-9_-]{15,}|eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{5,}|bearer\s+[a-zA-Z0-9._-]+|(?:api[_-]?key|password)\s*[=:]\s*\S+)/gi;

export function redactSecrets(text: string): { text: string; hits: number } {
  let hits = 0;
  const redact = (): string => {
    hits += 1;
    return "[已脱敏]";
  };
  const out = String(text || "").replace(PEM_BODY_RE, redact).replace(SENSITIVE_TOKEN_RE, redact);
  return { text: out, hits };
}

/** 敏感形状拒绝作为标签（sk- / api-key / password / token 等）。 */
export const SENSITIVE_TAG_RE = /(sk-|api[_-]?key|password|bearer\s|secret|token)/i;

export function normalizeTags(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  const out: string[] = [];
  const seen = new Set<string>();
  for (const item of raw) {
    let t = String(item ?? "")
      .replace(/^#+/, "")
      .replace(/[\x00-\x1F\x7F]/g, "")
      .replace(/[:#[\]{}"'|]+/g, " ") // 防 YAML 结构字符破坏 frontmatter 列表项
      .replace(/\s+/g, " ")
      .trim()
      .toLowerCase();
    if (!t) continue;
    t = t.slice(0, MAX_TAG_LEN);
    if (!t || seen.has(t) || SENSITIVE_TAG_RE.test(t)) continue;
    seen.add(t);
    out.push(t);
    if (out.length >= MAX_TAGS) break;
  }
  return out;
}

export function contentFingerprint(messages: ChatMessage[]): string {
  const last = messages[messages.length - 1];
  return `${messages.length}:${last?.ts ?? "no-ts"}`;
}

export function isDigestStale(d: SessionDigestData | undefined, messages: ChatMessage[]): boolean {
  if (!d?.fingerprint) return true;
  return d.fingerprint !== contentFingerprint(messages);
}

/** 执行阶段的幂等门：已出卡或同内容已有 digest 才跳过；空 digest 在续聊后必须允许重试。 */
export function shouldSkipDistill(
  digest: SessionDigestData | undefined,
  distilledAt: number | undefined,
  messages: ChatMessage[],
): boolean {
  return Boolean(distilledAt) || Boolean(digest && !isDigestStale(digest, messages));
}

export const DIGEST_SYSTEM_PROMPT = `你是知识守门人。判断这轮对话是否含有**三个月后仍值得查回**的知识。只输出一行 JSON（不要围栏、不要解释）:
{"tldr":"知识点标题≤30字","tags":["标签1","标签2"],"bullets":["要点1","要点2"],"memory":[{"type":"全局","content":"…"}]}

只建卡四类（tldr 用名词短语命名知识点，禁止复述剧情流水账）:
1. 决策+理由 —— 为什么选 A 不选 B、约束是什么
2. 坑与修法 —— 什么场景会坏、根因、怎么修
3. 可复用操作 —— 命令/流程/参数/配置，下次照做就能用
4. 外部事实 —— 报价、政策、期限、对方给出的关键信息

以下一律不建卡，返回空: {"tldr":"","tags":[],"bullets":[]}
- 任务流转（建卡/完成/打卡/改字段的过程本身）
- 查询结果的复述、清单罗列
- 寒暄、执行确认、能力边界说明

宁漏十轮，不多造一张。tags 2–5 个短标签（无 # 无密钥）；bullets 1–4 条每条≤40字，只写知识本身。

memory 字段与建卡独立（无则空数组）：只记用户明确的**个人口径**——纠正过你的理解（「不是 X 是 Y」）、长期习惯偏好、约定术语（「我说 X 指 Y」）。每条≤40字；type 只能取 全局/任务/会议/习惯/目标/领域/项目/联系人；最多 3 条，宁漏勿滥；任务流转与寒暄一律不记。
只输出 JSON 对象本身`;

function buildDigestTranscript(messages: ChatMessage[]): string | null {
  const turns = messages.filter((m) => m.role === "user" || m.role === "assistant");
  const lines: string[] = [];
  let used = 0;
  for (const m of turns) {
    const role = m.role === "user" ? "🧑" : "🤖";
    let content = String(m.content || "").replace(/\s+/g, " ").trim();
    if (!content) continue;
    if (content.length > PER_MSG_CAP) content = content.slice(0, PER_MSG_CAP) + "…";
    if (used + content.length > CHAR_BUDGET && lines.length > 0) {
      lines.push("…(后续已省略)…");
      break;
    }
    lines.push(`${role}: ${content}`);
    used += content.length;
  }
  return lines.length ? lines.join("\n") : null;
}

function parseDigestJson(raw: string): { tldr: string; tags: string[]; bullets: string[]; memory: Array<{ type: string; content: string }> } {
  let text = (raw || "").trim();
  const fence = text.match(/```(?:json)?\s*([\s\S]*?)```/i);
  if (fence) text = fence[1].trim();
  const start = text.indexOf("{");
  const end = text.lastIndexOf("}");
  if (start >= 0 && end > start) text = text.slice(start, end + 1);
  try {
    const obj = JSON.parse(text) as { tldr?: unknown; tags?: unknown; bullets?: unknown; memory?: unknown };
    const tldr = String(obj.tldr || "")
      .replace(/\s+/g, " ")
      .trim()
      .slice(0, MAX_TLDR);
    const tags = normalizeTags(obj.tags);
    const bullets = Array.isArray(obj.bullets)
      ? (obj.bullets as unknown[])
          .map((b) =>
            String(b ?? "")
              .replace(/\s+/g, " ")
              .trim()
              .slice(0, MAX_BULLET),
          )
          .filter(Boolean)
          .slice(0, MAX_BULLETS)
      : [];
    return { tldr, tags, bullets, memory: parseMemoryField(obj.memory) };
  } catch {
    return { tldr: "", tags: [], bullets: [], memory: [] };
  }
}

const MEMORY_DIGEST_TYPES = new Set(["全局", "任务", "会议", "习惯", "目标", "领域", "项目", "联系人"]);

/** 记忆候选解析：类型白名单、内容压平≤60 字、去重、≤3 条（宁漏勿滥）。 */
export function parseMemoryField(raw: unknown): Array<{ type: string; content: string }> {
  if (!Array.isArray(raw)) return [];
  const out: Array<{ type: string; content: string }> = [];
  const seen = new Set<string>();
  for (const item of raw) {
    const o = (item ?? {}) as { type?: unknown; content?: unknown };
    const type = String(o.type ?? "全局").trim();
    const content = String(o.content ?? "").replace(/\s+/g, " ").trim().slice(0, 60);
    if (!content || !MEMORY_DIGEST_TYPES.has(type) || seen.has(content)) continue;
    seen.add(content);
    out.push({ type, content });
    if (out.length >= 3) break;
  }
  return out;
}

/** LLM 抽取 digest。空 tldr 也返回（调用方照存指纹防反复重试）；无可摘录返回 null。 */
export async function extractDigest(cfg: LLMConfig, messages: ChatMessage[]): Promise<SessionDigestData | null> {
  const transcript = buildDigestTranscript(messages);
  if (!transcript) return null;
  const raw = await chat(cfg, DIGEST_SYSTEM_PROMPT, [{ role: "user", content: transcript }], 800);
  const parsed = parseDigestJson(raw);
  return {
    extractedAt: Date.now(),
    fingerprint: contentFingerprint(messages),
    tldr: parsed.tldr,
    tags: parsed.tags,
    bullets: parsed.bullets.length ? parsed.bullets : undefined,
    memory: parsed.memory.length ? parsed.memory : undefined,
  };
}

function safeTitle(raw: string): string {
  return (
    String(raw || "")
      .replace(/[\x00-\x1F\x7F#/\\"<>:|?*[\]]+/g, " ")
      .replace(/\s+/g, " ")
      .trim()
      .slice(0, 40) || "对话沉淀"
  );
}

/** 知识卡路径：`05 Notes/Knowledge/📌 <标题>.md`（校验器要求 📌 前缀）。 */
export function knowledgeCardPath(title: string): string {
  return `05 Notes/Knowledge/📌 ${safeTitle(title)}.md`;
}

export function sessionIdFromSource(source: string): string | null {
  return /（会话\s+([A-Za-z0-9]+)）$/.exec(source)?.[1] ?? null;
}

/** frontmatter source 限长时保留末尾会话 ID，供崩溃后的 distilledAt 恢复。 */
export function truncateSource(source: string, cap = 80): string {
  if (source.length <= cap) return source;
  const suffix = /（会话\s+[A-Za-z0-9]+）$/.exec(source)?.[0];
  if (suffix && suffix.length < cap) return source.slice(0, cap - suffix.length) + suffix;
  return source.slice(0, cap);
}

/** 生成知识卡 Markdown（内容全部过脱敏）。frontmatter 遵守 vault 契约（note+knowledge 的 status 枚举见 SUBTYPE_ENUMS）。 */
export function distillCardMarkdown(o: {
  title: string;
  source: string;
  digest: SessionDigestData;
  date: string;
}): { markdown: string; title: string; hits: number } {
  const t = redactSecrets(safeTitle(o.title));
  const title = t.text.trim() || "对话沉淀";
  // source 来自会话标题（即用户首条消息的截断），同样可能含密钥；正文与 frontmatter 共用脱敏结果。
  const source = redactSecrets(String(o.source || "Newton 对话"));
  let hits = t.hits + source.hits;
  const tagLines = ["knowledge", ...o.digest.tags.filter((x) => x !== "knowledge")]
    .slice(0, MAX_TAGS)
    .map((x) => `  - ${x}`);
  const parts: string[] = [
    "---",
    "type: note",
    "subtype: knowledge",
    `title: ${JSON.stringify(title)}`,
    `source: ${JSON.stringify(truncateSource(source.text))}`,
    "status: active",
    "tags:",
    ...tagLines,
    `createdAt: ${o.date}`,
    `updatedAt: ${o.date}`,
    "archived: false",
    "---",
    "",
    `# 📌 ${title}`,
    "",
    `> 来源：${source.text} · Newton 自动沉淀`,
    "",
    "## 知识点",
    "",
  ];
  const tldr = redactSecrets(o.digest.tldr || "");
  hits += tldr.hits;
  parts.push(tldr.text || "（会话含关键信息，详见要点）", "");
  if (o.digest.bullets?.length) {
    parts.push("## 要点", "");
    for (const b of o.digest.bullets) {
      const r = redactSecrets(b);
      hits += r.hits;
      parts.push(`- ${r.text}`);
    }
    parts.push("");
  }
  return { markdown: parts.join("\n"), title, hits };
}
