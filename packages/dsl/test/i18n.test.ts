import { test } from "node:test";
import assert from "node:assert/strict";
import { translateError, translateErrors } from "../src/i18n.ts";

test("有 code：按 locale 翻译，插 params", () => {
  const e = { line: 3, column: 5, message: "未知字段：input.x", code: "unknown-field" as const, params: { field: "input.x" } };
  assert.equal(translateError(e, "zh"), "3:5 未知字段：input.x");
  assert.equal(translateError(e, "en"), "3:5 Unknown field: input.x");
});

test("无 code：回退 message（不空）", () => {
  const e = { line: 1, column: 1, message: "某条没有 code 的中文错误" };
  assert.equal(translateError(e, "en"), "1:1 某条没有 code 的中文错误");
});

test("translateErrors 批量", () => {
  const es = [
    { line: 1, column: 1, message: "", code: "name-taken" as const, params: { name: "len" } },
    { line: 2, column: 2, message: "", code: "unknown-function" as const, params: { fn: "f" } },
  ];
  assert.deepEqual(translateErrors(es, "en"), ["1:1 Name \"len\" is already taken; cannot be used as a field/variable", "2:2 Unregistered function: f"]);
});
