/**
 * **数组高阶函数在全部上下文里的可用性**（系统性覆盖）。
 *
 * 之前的缺口都是「只在某条路径支持、别的路径漏了」。这里一次性锁定：
 *   - flow 值位置、算术/比较组合、嵌套（filter→count、map→last）
 *   - 模板：插值、if、for 容器
 *   - promptfn 表达式体
 *   - 明确不支持的：if 条件里直接用（要落 Cond，无 z3 编码）
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { parseFlow, checkFlow, lowerFlow } from "./_helpers.ts";
import { parsePromptFns } from "../src/parser.ts";
import { checkPromptFns } from "../src/checker.ts";

const CONTRACT = {
  input: {
    kind: "object" as const,
    fields: {
      plans: {
        kind: "array" as const,
        items: { kind: "object" as const, fields: { n: { kind: "int" as const }, t: { kind: "str" as const } } },
      },
      tags: { kind: "array" as const, items: { kind: "str" as const } },
    },
  },
  output: { n: { kind: "int" as const }, text: { kind: "str" as const }, ok: { kind: "bool" as const } },
};

function flowErrs(src: string): string[] {
  const p = parseFlow(src);
  if (!p.file) return p.errors.map((e) => e.message);
  /* _helpers 的 checkFlow 返回扁平 {types, errors} */
  const c = checkFlow(p.file, CONTRACT as never, "input");
  const l = lowerFlow(p.file, { name: "t", checked: c });
  return [...c.errors.map((e) => e.message), ...l.errors.map((e) => e.message)];
}

/* ── flow 值位置 + 组合 + 嵌套 ── */

test("flow：count + 算术 / 比较", () => {
  assert.deepEqual(flowErrs("x = count(input.plans, .n > 0) + 1;\noutput.n = x;"), []);
  assert.deepEqual(flowErrs("x = count(input.plans, .n > 0) * 2;\noutput.n = x;"), []);
  assert.deepEqual(flowErrs("ok2 = count(input.plans, .n > 0) > 0;\noutput.ok = ok2;"), []);
});

test("flow：嵌套 filter → count", () => {
  assert.deepEqual(flowErrs("s = filter(input.plans, .n > 0);\nc = count(s, .n > 0);\noutput.n = c;"), []);
});

test("flow：map → last", () => {
  assert.deepEqual(flowErrs("ts = map(input.plans, .t);\nf = last(ts);\noutput.text = prompt `${f}`;"), []);
});

/* ── 模板：插值 / if / for ── */

test("模板：插值里 count", () => {
  assert.deepEqual(flowErrs('p = prompt `${count(input.plans, .n > 0)}`;\noutput.text = p;'), []);
});

test("模板：if 里嵌套数组函数", () => {
  assert.deepEqual(
    flowErrs('p = prompt `${if count(filter(input.plans, .n > 0), .n > 0) > 0}yes${endif}`;\noutput.text = p;'),
    [],
  );
});

test("模板：for 容器 filter / sortBy / map", () => {
  assert.deepEqual(flowErrs('p = prompt `${for m in filter(input.plans, .n > 0)}${m.t}${endfor}`;\noutput.text = p;'), []);
  assert.deepEqual(flowErrs('p = prompt `${for m in sortBy(input.plans, .n)}${m.t}${endfor}`;\noutput.text = p;'), []);
  assert.deepEqual(flowErrs('p = prompt `${for x in map(input.plans, .t)}${x}${endfor}`;\noutput.text = p;'), []);
});

/* ── promptfn 表达式体 ── */

test("promptfn：表达式体里用 map", () => {
  const pf = parsePromptFns("promptfn titles(ps: input.plans) -> input.tags:\n  map(ps, .t)\n");
  assert.ok(pf.isOk());
  const c = checkPromptFns(pf.value, CONTRACT as never);
  assert.ok(c.isOk(), c.isErr() ? JSON.stringify(c.error.diagnostics) : "");
  assert.deepEqual(c.value.errors.map((e) => e.message), []);
});

/* ── 明确不支持：if 条件直接用（无 z3 编码） ── */

test("if 条件里直接用数组函数 → 报错（需先赋字段）", () => {
  const e = flowErrs("if count(input.plans, .n > 0) > 0: output.ok = true;");
  assert.ok(e.length > 0);
});
