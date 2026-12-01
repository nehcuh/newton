import assert from "node:assert/strict";
import { test } from "node:test";
import { contentFingerprint, distillCardMarkdown, sessionIdFromSource, shouldSkipDistill, truncateSource, type SessionDigestData } from "../src/digest";
import type { ChatMessage } from "../src/llm";

const messages: ChatMessage[] = [
  { role: "user", content: "第一轮", ts: 1 },
  { role: "assistant", content: "没有可沉淀内容", ts: 2 },
];

function digest(tldr = ""): SessionDigestData {
  return { extractedAt: 2, fingerprint: contentFingerprint(messages), tldr, tags: [] };
}

test("同内容已有 digest 时跳过，已出卡时始终跳过", () => {
  assert.equal(shouldSkipDistill(digest(), undefined, messages), true);
  assert.equal(shouldSkipDistill(undefined, 3, messages), true);
});

test("空 digest 的会话续聊后允许重新沉淀", () => {
  const grown = [...messages, { role: "user" as const, content: "补充关键决策与原因", ts: 3 }];
  assert.equal(shouldSkipDistill(digest(), undefined, grown), false);
});

test("来源限长仍保留会话 ID 供崩溃恢复", () => {
  const source = `${"很长的会话标题".repeat(20)}（会话 mwmu79oqy9g8us）`;
  const truncated = truncateSource(source);
  assert.equal(truncated.length, 80);
  assert.equal(sessionIdFromSource(truncated), "mwmu79oqy9g8us");
  assert.equal(sessionIdFromSource("（会话 wrongid）标题（会话 mwmu79oqy9g8us）"), "mwmu79oqy9g8us");
});

test("知识卡 frontmatter 与正文中的来源均脱敏", () => {
  const secret = "sk-" + "test123456789"; // 明确的假密钥，仅用于验证脱敏形状
  const result = distillCardMarkdown({
    title: "脱敏测试",
    source: `包含密钥的会话 ${secret}`,
    digest: { ...digest("标题"), bullets: ["要点"] },
    date: "2026-11-30",
  });
  assert.equal(result.markdown.includes(secret), false);
  assert.equal(result.hits, 1);
  assert.match(result.markdown, /来源：包含密钥的会话 \[已脱敏\]/);
});
