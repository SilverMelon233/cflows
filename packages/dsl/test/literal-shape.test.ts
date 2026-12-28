/**
 * **字面量形状检查**：混合类型数组 / 对象重复键。
 *
 * 这两类错误以前：
 *   - 混合数组 `[1, "a"]` → 只报「字段 x 的类型无法确定：元素类型未定」
 *     （误导：真正原因是元素类型不一致）
 *   - 对象重复键 `{a: 1, a: "s"}` → 静默通过（后者覆盖前者）
 *
 * 现在都要在编译期报出准确的原因。
 */
import { test } from "node:test";
import assert from "node:assert/strict";

import { parsePackage } from "../src/package.ts";
import { checkResult } from "./_helpers.ts";
import { checkFragment } from "../src/fragment-check.ts";

const CONTRACT: any = {
  input: { kind: "object", fields: { n: { kind: "int" }, s: { kind: "str" } } },
  output: {
    text: { kind: "str" },
    tags: { kind: "array", items: { kind: "str" } },
    nums: { kind: "array", items: { kind: "float" } },
  },
};

function check(main: string): string[] {
  const r = parsePackage({ name: "t", files: [{ path: "t.flow", content: main }] } as any);
  const res: any = r.isOk() ? r.value : r.error.partial;
  if (!res.file) return ["PARSE:" + res.errors.map((e: any) => e.message).join(";")];
  return checkResult(res.file, CONTRACT, "input")
    .errors.map((e) => e.message)
    .filter((m) => !m.includes("input 的类型无法确定"));
}

/* ══════════════ 混合类型数组 ══════════════ */

test("混合数组：字面量 [1, \"a\"] → 报元素类型不一致（不再是「元素类型未定」）", () => {
  const e = check('x = [1, "a"];\noutput.text = "y";');
  assert.ok(e.some((m) => /元素类型不一致/.test(m)), `应报不一致，实际：${JSON.stringify(e)}`);
  assert.ok(!e.some((m) => /元素类型未定/.test(m)), `不应再报未定，实际：${JSON.stringify(e)}`);
});

test("混合数组：字段 [input.n, input.s] → 报不一致", () => {
  const e = check("x = [input.n, input.s];\noutput.text = \"y\";");
  assert.ok(e.some((m) => /元素类型不一致/.test(m)), JSON.stringify(e));
});

test("混合数组：嵌套 [[\"a\"], [1]] → 报不一致", () => {
  const e = check('output.tags = [["a"], [1]];');
  assert.ok(e.some((m) => /元素类型不一致/.test(m)), JSON.stringify(e));
});

test("混合数组作为函数实参 len([1, \"a\"]) → 报一次（不重复）", () => {
  const e = check('x = len([1, "a"]);\noutput.text = "y";');
  const hit = e.filter((m) => /元素类型不一致/.test(m));
  assert.equal(hit.length, 1, `不应重复报，实际：${JSON.stringify(e)}`);
});

test("数值混用 [1, 2.5] → 允许（int/float 可共存）", () => {
  assert.deepEqual(check('x = [1, 2.5];\noutput.text = "y";'), []);
});

test("正常数组不误报", () => {
  assert.deepEqual(check('x = [1, 2, 3];\noutput.text = "y";'), []);
  assert.deepEqual(check('output.tags = [];'), []);
});

test("模板/片段里也检查混合数组", () => {
  const ft = (p: string): any => (p === "input.s" ? { kind: "str" } : p === "input.n" ? { kind: "int" } : null);
  const issues = checkFragment({ kind: "expr", text: '[1, "a"]', fieldType: ft });
  assert.ok(issues.some((i) => /元素类型不一致/.test(i.message)));
});

/* ══════════════ 对象重复键 ══════════════ */

test("对象重复键 {a: 1, a: \"s\"} → 报错", () => {
  const e = check('x = {a: 1, a: "s"};\noutput.text = "y";');
  assert.ok(e.some((m) => /重复的键：a/.test(m)), JSON.stringify(e));
});

test("嵌套对象重复键 {o: {a: 1, a: \"s\"}} → 报错", () => {
  const e = check('x = {o: {a: 1, a: "s"}};\noutput.text = "y";');
  assert.ok(e.some((m) => /重复的键：a/.test(m)), JSON.stringify(e));
});

test("重复键即使同类型也报错（几乎总是笔误）", () => {
  const e = check('x = {a: 1, a: 2};\noutput.text = "y";');
  assert.ok(e.some((m) => /重复的键：a/.test(m)), JSON.stringify(e));
});

test("正常对象不误报", () => {
  assert.deepEqual(check('x = {a: 1, b: "s"};\noutput.text = "y";'), []);
});

test("模板/片段里也检查重复键", () => {
  const issues = checkFragment({ kind: "expr", text: "{a: 1, a: 2}" });
  assert.ok(issues.some((i) => /重复的键：a/.test(i.message)));
});
