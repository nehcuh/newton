import assert from "node:assert/strict";
import { test } from "node:test";
import { validDate, validDue } from "../src/contract";

test("拒绝正则合法但日历不存在的日期", () => {
  assert.equal(validDate("2026-11-30"), true);
  assert.equal(validDate("2027-02-29"), false);
  assert.equal(validDate("2026-02-31"), false);
  assert.equal(validDate("2026-03-08"), true); // 某些时区午夜 DST 跳变，纯日期仍合法
  assert.equal(validDate("2026-09-06"), true);
  assert.equal(validDue("2026-11-30 14:00"), true);
  assert.equal(validDue("2026-11-31 14:00"), false);
});
