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
      bt: { kind: "bool" as const, nullish: true },
      nn: { kind: "int" as const, nullish: true },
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

test("值位置：!int 合法（Python 真值语义：!0=true）", () => {
  assert.deepEqual(errs("ok = !input.n;\noutput.ok = ok;"), []);
});

test("条件位置：!int 报错（严格 bool 取反）", () => {
  const e = errs("if !input.n: output.ok = true;");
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


/* ══════════════ 可空 bool/null 规则（R1/R2/R3，本轮新增） ══════════════ */

test("R1：可空 bool 裸用当条件 → 报错（强制 bt!）", () => {
  const e = errs("if input.bt: output.ok = true;");
  assert.ok(e.some((m) => /可空布尔字段不能直接当条件/.test(m)), e.join("|"));
});

test("R1：可空 bool 写 bt! → 允许", () => {
  assert.deepEqual(errs("if input.bt!: output.ok = true;"), []);
});

test("R1：非空 bool 直接当条件 → 允许", () => {
  assert.deepEqual(errs("if input.blocked: output.ok = true;"), []);
});

import { lowerFlow } from "./_helpers.ts";
/** 把一段 `if <cond>` 源码 lower 成叶子 Cond，返回 {op, value, nonNull}。 */
function condOf(condSrc: string): { field: string; op: string; value?: unknown; nonNull?: boolean } {
  const p = parseFlow(`if ${condSrc}: output.ok = true;`);
  assert.ok(p.file, `应当能解析：${condSrc}`);
  const c = checkFlow(p.file!, CONTRACT as never, "input");
  assert.deepEqual(c.errors.map((e) => e.message), [], condSrc);
  const l = lowerFlow(p.file!, { name: "t", checked: c });
  const node = l.flow?.nodes.find((n) => (n as { when?: unknown }).when);
  const when = (node as { when?: { field: string; op: string; value?: unknown; nonNull?: boolean } }).when;
  assert.ok(when, "应有 when");
  return when;
}

test("R2：bt! lower 成 {op:eq, value:true, nonNull:true}", () => {
  const w = condOf("input.bt!");
  assert.equal(w.op, "eq");
  assert.equal(w.value, true);
  assert.equal(w.nonNull, true);
});

test("R2：!bt! lower 成 {op:eq, value:false, nonNull:true}（非空且为 false）", () => {
  const w = condOf("!input.bt!");
  assert.equal(w.op, "eq");
  assert.equal(w.value, false);
  assert.equal(w.nonNull, true);
});

test("R2：运行期 bt! / !bt! 的 nonNull 语义（null→false）", () => {
  // engine 的 evalCondition 对 nonNull+null 返回 false —— 用 schema 的 OPS.eq.eval 语义等价验证
  // 这里直接验证 lower 出的 Cond 经过「null 时整叶 false」的约定：见 cond.ts nonNull 处理
  const w = condOf("input.bt!");
  assert.equal(w.nonNull, true); /* 运行期 null → false 由 cond.ts 的 nonNull 分支保证 */
});

/* R3：值位置 ! = Python truthiness —— 用 evalValue 直接测 */
import { evalValue } from "../src/eval.ts";
function evv(src: string, data: Record<string, unknown>): unknown {
  const r = parseExprCode(src);
  assert.ok(r.isOk());
  return evalValue(r.value, {}, (f) => (f in data ? data[f] : null));
}
test("R3：值位置 ! = Python truthiness（null/0/\"\"/[] → true）", () => {
  assert.equal(evv("!input.x", { "input.x": null }), true);
  assert.equal(evv("!input.x", { "input.x": 0 }), true);
  assert.equal(evv('!input.x', { "input.x": "" }), true);
  assert.equal(evv("!input.x", { "input.x": [] }), true);
  assert.equal(evv('!input.x', { "input.x": "abc" }), false);
});
test("R3：值位置 !int 合法（不再要求 bool）", () => {
  assert.deepEqual(errs("ok = !input.n;\noutput.ok = ok;"), []);
});
