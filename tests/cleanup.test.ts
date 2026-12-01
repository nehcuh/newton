import assert from "node:assert/strict";
import { test } from "node:test";
import { classifySession } from "../src/cleanup";
import type { ChatSession } from "../src/sessions";

function session(messages: ChatSession["messages"]): ChatSession {
  return { id: "s1", title: "测试", createdAt: 1, updatedAt: 2, messages };
}

test("保留没有动作块但已有有效回答的单轮会话", () => {
  const s = session([
    { role: "user", content: "解释一下 PARA", ts: 1 },
    { role: "assistant", content: "PARA 是项目、领域、资源、归档的组织方法……", ts: 2 },
  ]);
  assert.equal(classifySession(s).autoDelete, false);
});

test("清理没有有效回答、动作或附件的单轮壳会话", () => {
  const s = session([{ role: "user", content: "尚未得到回复的问题", ts: 1 }]);
  assert.equal(classifySession(s).autoDelete, true);
});

test("清理空会话但保留分支", () => {
  const empty = session([]);
  assert.equal(classifySession(empty).autoDelete, true);
  assert.equal(classifySession({ ...empty, branchOf: "parent" }).autoDelete, false);
});
