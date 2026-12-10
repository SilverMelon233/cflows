/**
 * **片段级校验**（编辑器输入框实时报错）。
 *
 * `checkFragment` 对单个节点的某个字段做类型/语义检查 —— 不跑整包编译。
 */
import { test } from "node:test";
import assert from "node:assert/strict";

import { checkFragment } from "../src/fragment-check.ts";

const ft = (p: string): any => {
  if (p === "input.n") return { kind: "int" };
  if (p === "input.s") return { kind: "str" };
  if (p === "input.ok") return { kind: "bool" };
  return null;
};

test("expr：合法表达式通过", () => {
  assert.deepEqual(checkFragment({ kind: "expr", text: "input.n + 1", fieldType: ft }), []);
});

test("expr：类型不符报错", () => {
  const issues = checkFragment({ kind: "expr", text: "input.s + 1", fieldType: ft });
  assert.ok(issues.length > 0);
  assert.match(issues[0]!.message, /数值/);
});

test("expr：语法错误报错（位置归一为正数）", () => {
  const issues = checkFragment({ kind: "expr", text: "input.n +", fieldType: ft });
  assert.ok(issues.length > 0);
  assert.ok(issues[0]!.line >= 1, "行号应为正数");
});

test("cond：合法数值比较通过", () => {
  assert.deepEqual(checkFragment({ kind: "cond", text: "input.n > 3", fieldType: ft }), []);
});

test("cond：字符串有序比较被拒（z3 不可靠）", () => {
  const issues = checkFragment({ kind: "cond", text: 'input.s > "a"', fieldType: ft });
  assert.ok(issues.some((i) => /有序比较只能用于数值/.test(i.message)));
});

test("cond(value)：值位置允许字符串比较", () => {
  assert.deepEqual(
    checkFragment({ kind: "cond", text: 'input.s > "a"', fieldType: ft, context: "value" }),
    [],
  );
});

test("cond：不可编码的调用被拒（if 条件不能有函数调用）", () => {
  const issues = checkFragment({ kind: "cond", text: "len(input.s) > 0", fieldType: ft });
  assert.ok(issues.length > 0);
});

test("returns：合法类型语法通过", () => {
  assert.deepEqual(checkFragment({ kind: "returns", text: "{a: str, b: [int]}" }), []);
});

test("returns：语法错误报错", () => {
  const issues = checkFragment({ kind: "returns", text: "{a: str,,}" });
  assert.ok(issues.length > 0);
  assert.match(issues[0]!.message, /类型语法错误/);
});

test("未传 fieldType：只做纯语法检查（字段推不出类型不误报）", () => {
  assert.deepEqual(checkFragment({ kind: "expr", text: "some.unknown.path" }), []);
});
