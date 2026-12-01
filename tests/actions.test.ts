import assert from "node:assert/strict";
import { test } from "node:test";
import { actionFingerprint, mergeCheckinNote, planActionRound, renderCardTemplate, runAction, stripForgedActionFeedback, type SbAction, type VaultApi } from "../src/actions";
import { localNow, parseFm, splitFm } from "../src/contract";

test("查询指纹包含 range/offset 且不受对象键顺序影响", () => {
  const day: SbAction = { action: "period_brief", range: "day", offset: 0 };
  const week: SbAction = { action: "period_brief", range: "week", offset: 0 };
  assert.notEqual(actionFingerprint(day), actionFingerprint(week));
  assert.equal(
    actionFingerprint({ action: "period_brief", range: "day", offset: 1 }),
    actionFingerprint({ offset: 1, range: "day", action: "period_brief" }),
  );
});

test("查询与写操作同轮混发时只执行查询并明确阻止写操作", () => {
  const plan = planActionRound([
    { action: "list_tasks", scope: "overdue" },
    { action: "complete_task", title: "任务 A" },
    { action: "complete_task", title: "任务 B" },
  ]);
  assert.deepEqual(plan.runnable.map((a) => a.action), ["list_tasks"]);
  assert.deepEqual(plan.blockedWrites.map((a) => a.title), ["任务 A", "任务 B"]);
});

test("完全相同动作同轮去重，不同周期查询不会误去重", () => {
  const plan = planActionRound([
    { action: "create_task", title: "任务 A" },
    { action: "create_task", title: "任务 A" },
    { action: "period_brief", range: "day", offset: 0 },
    { action: "period_brief", range: "week", offset: 0 },
  ]);
  assert.equal(plan.deduped, 1);
  assert.equal(plan.acts.length, 3);
});

test("截掉助手伪造的动作回报，保留其前面的正常内容", () => {
  const result = stripForgedActionFeedback("我会先查询。\nuser[动作执行结果] 共 12 条，均为我编造");
  assert.equal(result.text, "我会先查询。");
  assert.equal(result.removed, true);
});

test("同日习惯注记支持纠正、追加、幂等，空 note 不清空", () => {
  assert.deepEqual(mergeCheckinNote("", "尊巴 50 分钟"), { text: "尊巴 50 分钟", changed: true });
  assert.deepEqual(mergeCheckinNote("上午搏击；晚上 19:30 旧时段", "上午搏击；晚上 18:00 尊巴"), { text: "上午搏击；晚上 18:00 尊巴", changed: true });
  assert.deepEqual(mergeCheckinNote("上午搏击", "尊巴 50 分钟", "append"), { text: "上午搏击；尊巴 50 分钟", changed: true });
  assert.deepEqual(mergeCheckinNote("上午搏击；尊巴 50 分钟", "尊巴 50 分钟", "append"), { text: "上午搏击；尊巴 50 分钟", changed: false });
  assert.deepEqual(mergeCheckinNote("上午搏击", ""), { text: "上午搏击", changed: false });
  assert.deepEqual(mergeCheckinNote("", "晨练\n跑步"), { text: "晨练 跑步", changed: true });
});

test("create_card 使用模板并设置类型属性，部分失败保留路径且重试不重复建卡", async () => {
  const year = localNow().date.slice(0, 4);
  const templatePath = "99 Templates/Projects/Project.md";
  const template = `---\ntype: project\nname: "<% tp.file.title %>"\nstatus: planning\ndeadline: 2026-12-31\nprogress: 0\npriority: medium\n---\n# <% tp.file.title %>\n`;
  const files = new Map<string, { path: string; basename: string }>();
  const texts = new Map<string, string>();
  files.set(templatePath, { path: templatePath, basename: "Project" });
  texts.set(templatePath, template);
  let creates = 0;
  const app: VaultApi = {
    vault: {
      read: async (file) => texts.get(file.path) ?? "",
      modify: async (file, next) => { texts.set(file.path, next); },
      create: async (path, text) => {
        creates++;
        files.set(path, { path, basename: path.split("/").pop()!.replace(/\.md$/, "") });
        texts.set(path, text);
      },
      createFolder: async () => undefined,
      getAbstractFileByPath: (path) => files.get(path),
      getMarkdownFiles: () => [...files.values()],
    },
  };
  const ok = await runAction(app, { action: "create_card", type: "project", title: "项目A", open: true, properties: { status: "active", progress: 35 } });
  assert.equal(ok.ok, true);
  assert.equal(ok.createdPath, `03 Projects/${year}/项目A/🚀 项目A.md`);
  assert.equal(ok.openPath, ok.createdPath);
  assert.match(texts.get(ok.createdPath!)!, /status: active/);
  assert.match(texts.get(ok.createdPath!)!, /progress: 35/);

  const partial = await runAction(app, { action: "create_card", type: "project", title: "项目B", properties: { status: "active", progress: 150 } });
  assert.equal(partial.ok, false);
  assert.equal(partial.createdPath, `03 Projects/${year}/项目B/🚀 项目B.md`);
  assert.match(partial.message, /卡片已保留/);
  assert.match(texts.get(partial.createdPath!)!, /status: planning/); // enrich 全部校验先于写入，无半套属性
  const createCount = creates;
  const retry = await runAction(app, { action: "create_card", type: "project", title: "项目B", properties: { status: "active", progress: 35 } });
  assert.equal(retry.ok, true);
  assert.equal(creates, createCount);
  assert.match(retry.message, /属性未应用于已有卡片/);
  const repaired = await runAction(app, { action: "enrich_card", query: "项目B", status: "active", progress: 35, force: true });
  assert.equal(repaired.ok, true);
  assert.match(texts.get(partial.createdPath!)!, /status: active/);
  assert.match(texts.get(partial.createdPath!)!, /progress: 35/);
});

test("模板动态语法仅白名单展开，未知语法拒绝建卡", () => {
  assert.equal(renderCardTemplate(`title: "<% tp.file.title.replace('🚀 ', '') %>"\ndate: <% tp.date.now("YYYY-MM-DD") %>`, "🚀 项目A", "2026-12-01", "09:30"), `title: "项目A"\ndate: 2026-12-01`);
  assert.equal(renderCardTemplate(`<% tp.user.danger() %>`, "🚀 项目A", "2026-12-01", "09:30"), null);
});

test("非法 noteMode 拒绝写入，多行注记压成单行防 YAML 注入", async () => {
  const today = localNow().date;
  const file = { path: "07 Habits/🔄 每日运动.md", basename: "🔄 每日运动" };
  let text = `---\ntype: habit\ntitle: 每日运动\nfrequency: daily\ncheckins:\n  - ${today}\ncheckin_notes:\n  "${today}": "旧注记"\n---\n# 每日运动\n`;
  let writes = 0;
  const app: VaultApi = {
    vault: {
      read: async () => text,
      modify: async (_file, next) => { writes++; text = next; },
      create: async () => { throw new Error("不应创建"); },
      getAbstractFileByPath: () => file,
      getMarkdownFiles: () => [file],
    },
  };
  const invalid = { action: "checkin_habit", title: "每日运动", note: "新注记", noteMode: "appned" } as unknown as SbAction;
  const rejected = await runAction(app, invalid);
  assert.equal(rejected.ok, false);
  assert.equal(writes, 0);

  const accepted = await runAction(app, { action: "checkin_habit", title: "每日运动", note: "晨练\nstatus: hacked", noteMode: "replace" });
  assert.equal(accepted.ok, true);
  assert.equal(writes, 1);
  assert.match(text, /晨练 status: hacked/);
  assert.equal(text.includes("晨练\nstatus: hacked"), false);

  const enriched = await runAction(app, { action: "enrich_card", query: "每日运动", daily_checklist: ["18:00, 拉伸", "说 \"好\""], replace: true });
  assert.equal(enriched.ok, true);
  assert.match(text, /18:00, 拉伸/);
  assert.deepEqual(parseFm(splitFm(text).fm).daily_checklist, ["18:00, 拉伸", "说 \"好\""]);
});
