import assert from "node:assert/strict";
import { test } from "node:test";
import { buildSynthesisInput, SYNTHESIS_SYSTEM_PROMPT } from "../src/synthesis";

test("深层合成输入包含知识卡正文摘要而非只有标题", () => {
  const input = buildSynthesisInput([], [
    { title: "📌 卡 A", excerpt: "动作清单已经支持 create_meeting。" },
    { title: "📌 卡 B", excerpt: "旧回复曾误判为不能创建会议。" },
  ]);
  assert.match(input, /动作清单已经支持 create_meeting/);
  assert.match(input, /旧回复曾误判为不能创建会议/);
});

test("合成提示禁止仅凭标题推断内容关系", () => {
  assert.match(SYNTHESIS_SYSTEM_PROMPT, /不得仅凭标题相似/);
  assert.match(SYNTHESIS_SYSTEM_PROMPT, /摘要不足以判断就不要建 link/);
});
