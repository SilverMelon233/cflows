/**
 * **有序比较 + 值/条件路径分层**（P0 修复的回归防护）。
 *
 * 锁定：
 *   ① 通用语句（值位置）允许 数值 和 **字符串** 的有序比较
 *   ② `if` 条件只允许数值（字符串被拒，因 z3 里 str 是下标）
 *   ③ 运行期字符串按字典序（不是 `as number` 的 NaN）
 *   ④ `!` 作用于非 bool 报错（值位置也要校验）
 */
import { test } from "node:test";
import assert from "node:assert/strict";

import { parseFlow, checkFlow } from "./_helpers.ts";
import { parseExprCode } from "../src/parser.ts";
import { evalCondAst } from "../src/eval.ts";

const CONTRACT = {
  input: {
    kind: "object" as const,
    fields: {
      a: { kind: "str" as const },
      b: { kind: "str" as const },
      n: { kind: "int" as const },
      blocked: { kind: "bool" as const },
      tags: { kind: "array" as const, items: { kind: "str" as const } },
    },
  },
  output: { ok: { kind: "bool" as const } },
};

function errs(src: string): string[] {
  const p = parseFlow(src);
  if (!p.file) return p.errors.map((e) => e.message);
  return checkFlow(p.file, CONTRACT as never, "input").errors.map((e) => e.message);
}

/* ══════════════ 编译期：值 vs 条件 ══════════════ */

test("值位置：字符串 < 字符串 允许", () => {
  assert.deepEqual(errs("ok = input.a < input.b;\noutput.ok = ok;"), []);
});

test("if 条件：字符串 < 字符串 拒绝", () => {
  const e = errs("if input.a < input.b: output.ok = true;");
  assert.ok(e.some((m) => /有序比较只能用于数值/.test(m)), e.join("|"));
});

test("值位置：数字比较允许（两处都 OK）", () => {
  assert.deepEqual(errs("ok = input.n > 5;\noutput.ok = ok;"), []);
  assert.deepEqual(errs("if input.n > 5: output.ok = true;"), []);
});

test("值位置：!非bool（int）报错", () => {
  const e = errs("ok = !input.n;\noutput.ok = ok;");
  assert.ok(e.some((m) => /必须是 bool/.test(m)), e.join("|"));
});

test("值位置：!bool 允许", () => {
  assert.deepEqual(errs("ok = !input.blocked;\noutput.ok = ok;"), []);
});

/* ══════════════ 运行期：字典序 ══════════════ */

function evalCond(src: string, data: Record<string, unknown>): boolean {
  const r = parseExprCode(src);
  assert.ok(r.isOk());
  return evalCondAst(r.value as never, {}, (f) => (f in data ? data[f] : null));
}

test("运行期：'aaa' < 'bbb' = true", () => {
  assert.equal(evalCond("input.a < input.b", { "input.a": "aaa", "input.b": "bbb" }), true);
});

test("运行期：'bbb' < 'aaa' = false", () => {
  assert.equal(evalCond("input.a < input.b", { "input.a": "bbb", "input.b": "aaa" }), false);
});

test("运行期：'apple' < 'banana' = true（不被强转 NaN）", () => {
  assert.equal(evalCond("input.a < input.b", { "input.a": "apple", "input.b": "banana" }), true);
});

test("运行期：数字比较仍正确", () => {
  assert.equal(evalCond("input.n > 5", { "input.n": 6 }), true);
  assert.equal(evalCond("input.n > 5", { "input.n": 4 }), false);
});

/* ══════════════ 空值判断（确认已支持） ══════════════ */

test("空值：空数组 isEmpty=true / 非空=false", () => {
  assert.equal(evalCond("input.tags isEmpty", { "input.tags": [] }), true);
  assert.equal(evalCond("input.tags isEmpty", { "input.tags": ["a"] }), false);
});

test("空值：null == null / null != null", () => {
  assert.equal(evalCond("input.a == null", { "input.a": null }), true);
  assert.equal(evalCond("input.a != null", { "input.a": null }), false);
});

test("空值：!isEmpty 取反", () => {
  assert.equal(evalCond("!(input.tags isEmpty)", { "input.tags": [] }), false);
  assert.equal(evalCond("!(input.tags isEmpty)", { "input.tags": ["a"] }), true);
});
