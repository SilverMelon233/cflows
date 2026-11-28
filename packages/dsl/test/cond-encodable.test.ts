/**
 * 判定「能不能进 `if`」的唯一规则：`cond-encodable.ts`。
 *
 * ## 为什么单独一个文件
 *
 * 这条规则以前是**隐式**的 —— parser 只认 8 个算子关键字，所以
 * `if len(x) > 0` 能解析、能过 checker，直到 lower 才报错。这里有三个
 * 回归测试，对应三个真实踩过的坑：
 *
 *   ① `len(x)` / `subsetOf(x, …)` 做条件     → 曾经 lower 才报
 *   ② `elementOf (len(x))`                   → 曾经静默产出 `values: [null]`
 *   ③ `elementOf ("a", len(x))` 元组混入调用 → 同上
 *
 * 同时要保证**模板**条件不受影响（`${if len(x) > 0}` 合法，立即求值）。
 */
import { test } from "node:test";
import assert from "node:assert/strict";

import { parseFlow } from "../src/parser.ts";
import { checkFlow } from "../src/checker.ts";
import { lowerFlow } from "../src/lower.ts";
import type { FlowContract } from "../../schema/src/field-types.ts";

const CONTRACT: FlowContract = {
  input: {
    kind: "object",
    fields: {
      tags: { kind: "array", items: { kind: "str" } },
      n: { kind: "int" },
      s: { kind: "str" },
    },
  },
  output: { ok: { kind: "bool" }, x: { kind: "int" } },
};

/** 检查条件源码，返回错误消息（parse 失败也算错误）。 */
function checkCond(src: string): string[] {
  const parsed = parseFlow(src);
  if (parsed.errors.length > 0) {
    return parsed.errors.map((e) => e.message);
  }
  const checked = checkFlow(parsed.file!, CONTRACT, "input");
  return checked.errors.map((e) => e.message);
}

/* ══════════════ ① 内建函数不能直接做条件 ══════════════ */

test("cond：内建函数不能直接进 if（len）", () => {
  const errs = checkCond(`
if len(input.tags) > 0 {
    output.ok = true;
}
`);
  assert.ok(errs.length > 0, "应当报错");
  /* `len(x)` 是操作数（比较左侧），措辞与「整体不能当条件」不同 */
  assert.match(errs.join("\n"), /不能直接用这种表达式|不能直接作为 if 的条件/);
});

test("cond：内建函数不能直接进 if（subsetOf）", () => {
  const errs = checkCond(`
if subsetOf(input.tags, ["a"]) {
    output.ok = true;
}
`);
  assert.ok(errs.length > 0, "应当报错");
  assert.match(errs.join("\n"), /不能直接作为 if 的条件/);
});

test("cond：报错信息给出「先赋给字段」的写法", () => {
  const parsed = parseFlow(`
if len(input.tags) > 0 {
    output.ok = true;
}
`);
  const checked = checkFlow(parsed.file!, CONTRACT, "input");
  const hint = checked.errors[0]?.hint ?? "";
  assert.match(hint, /n = len\(xs\)/, "应当提示先赋值");
});

/* ══════════════ ② elementOf 的元组不能藏函数调用 ══════════════ */

test("cond：elementOf 的元组里不能有函数调用", () => {
  const errs = checkCond(`
if input.s elementOf ("a", len(input.tags)) {
    output.ok = true;
}
`);
  assert.ok(errs.length > 0, "应当报错");
  assert.match(errs.join("\n"), /字面量元组里只能是字面量/);
});

/**
 * 回归：**静默降级**。
 *
 * 以前 `literalValueOf` 对不支持的表达式返回 `null`，于是
 * `elementOf ("a", len(x))` 产出 `values: ["a", null]` —— 条件语义
 * 完全错误，却因为形状合法而混进 z3 证明。
 *
 * 现在必须**在 checker 阶段被拒**，且 lower 也不产出这种条件。
 */
test("cond：elementOf 元组混入调用不会静默产出 null 值", () => {
  const parsed = parseFlow(`
if input.s elementOf ("a", len(input.tags)) {
    output.ok = true;
}
`);
  assert.deepEqual(parsed.errors, [], "语法本身合法");

  const checked = checkFlow(parsed.file!, CONTRACT, "input");
  assert.ok(checked.errors.length > 0, "checker 必须拦住");

  /* 即使强行 lower，也不能产出 values 含 null 的条件 */
  const lowered = lowerFlow(parsed.file!, { name: "t", checked: { ...checked, errors: [] } });
  const conds = (lowered.flow?.nodes ?? [])
    .map((n) => (n as { when?: { values?: readonly unknown[] } }).when)
    .filter((w): w is { values?: readonly unknown[] } => w !== undefined && w.values !== undefined);
  for (const c of conds) {
    assert.ok(
      !(c.values ?? []).includes(null),
      `条件不应含 null 字面量：${JSON.stringify(c)}`,
    );
  }
});

/* ══════════════ ③ 合法的条件形态仍然通过 ══════════════ */

test("cond：字段比较照常通过", () => {
  assert.deepEqual(
    checkCond(`
if input.n > 0 {
    output.ok = true;
} else {
    output.ok = false;
}
`),
    [],
  );
});

test("cond：isEmpty 一元算子照常通过", () => {
  assert.deepEqual(
    checkCond(`
if input.tags isEmpty {
    output.ok = true;
} else {
    output.ok = false;
}
`),
    [],
  );
});

test("cond：elementOf 两侧都是字段/字面量照常通过", () => {
  assert.deepEqual(
    checkCond(`
if input.s elementOf input.tags {
    output.ok = true;
} else {
    output.ok = false;
}
`),
    [],
  );
});

/* ══════════════ ④ 模板条件**不受**该限制 ══════════════ */

/**
 * 模板是**立即求值**的（`evalValue`），不经过 `Cond` 存储、不进 z3。
 *
 * 所以 `${if len(x) > 0}` 完全合法。这条测试保护「不要把 checklist
 * 顺手套到模板上」这个边界。
 */
test("cond：模板里的 ${if len(...) > 0} 仍然合法", () => {
  const parsed = parseFlow('prompt.x = prompt `a${if len(input.tags) > 0}b${endif}`;');
  assert.deepEqual(parsed.errors, []);
  const checked = checkFlow(parsed.file!, CONTRACT, "input");
  assert.deepEqual(
    checked.errors.map((e) => e.message),
    [],
    "模板条件是立即求值，不该套用 Cond 的可编码性限制",
  );
});