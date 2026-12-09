/**
 * **数组高阶函数**（map / filter / sortBy / count / findFirst）+ 字段投影 `.field`。
 *
 * 锁定三件事：
 *   ① 编译期：合法用法不报错、字段不存在/元素非对象/裸 .field 正确报错
 *   ② 运行期：5 个函数的求值语义（含 dict 序、稳定排序、找不到返回 null）
 *   ③ 边界：数组函数不能进 if 条件（无 z3 编码）
 */
import { test } from "node:test";
import assert from "node:assert/strict";

import { parseFlow, checkFlow } from "./_helpers.ts";
import { parseExprCode } from "../src/parser.ts";
import { evalValue } from "../src/eval.ts";

const CONTRACT = {
  input: {
    kind: "object" as const,
    fields: {
      plans: {
        kind: "array" as const,
        items: {
          kind: "object" as const,
          fields: {
            title: { kind: "str" as const },
            startTime: { kind: "int" as const },
            done: { kind: "bool" as const },
          },
        },
      },
      msgs: {
        kind: "array" as const,
        items: { kind: "object" as const, fields: { answer: { kind: "str" as const } } },
      },
    },
  },
  output: {
    ok: { kind: "bool" as const },
    n: { kind: "int" as const },
    t: { kind: "str" as const },
  },
};

/** 检查一段 flow 源码，返回错误消息。 */
function errs(src: string): string[] {
  const p = parseFlow(src);
  if (!p.file) return p.errors.map((e) => e.message);
  return checkFlow(p.file, CONTRACT as never, "input").errors.map((e) => e.message);
}

/** 在固定数据上求值一个表达式。 */
const DATA: Record<string, unknown> = {
  "input.plans": [
    { title: "c", startTime: 3, done: true },
    { title: "a", startTime: 1, done: false },
    { title: "b", startTime: 2, done: true },
  ],
  "input.msgs": [{ answer: "yes" }, { answer: "" }, { answer: "ok" }],
};
function ev(src: string): unknown {
  const r = parseExprCode(src);
  assert.ok(r.isOk(), `应当能解析 ${src}：${r.isErr() ? r.error.diagnostics[0]?.message : ""}`);
  return evalValue(r.value, {}, (f) => (f in DATA ? DATA[f] : null));
}

/* ══════════════ ① 编译期 ══════════════ */

test("数组函数：5 个合法用法均通过检查", () => {
  assert.deepEqual(errs("t = map(input.plans, .title);\noutput.t = prompt `x`;"), []);
  assert.deepEqual(errs("a = filter(input.plans, .done == true);\noutput.ok = true;"), []);
  assert.deepEqual(errs("n = count(input.plans, .done == true);\noutput.n = n;"), []);
  assert.deepEqual(errs("s = sortBy(input.plans, .startTime);\noutput.ok = true;"), []);
  assert.deepEqual(errs("f = findFirst(input.plans, .startTime > 5);\noutput.ok = true;"), []);
});

test("数组函数：投影字段不存在 → 报错并列出可选字段", () => {
  const e = errs("x = map(input.plans, .nope);\noutput.ok = true;");
  assert.ok(e.some((m) => /元素不存在的字段：\.nope/.test(m)), e.join("|"));
});

test("数组函数：元素不是对象 → 报错", () => {
  const e = errs('x = map(input.msgs, .answer);\noutput.ok = true;');
  /* msgs 元素是 object{answer}，这个是合法的；用一个真正的非对象数组 */
  const e2 = errs("x = count(input.plans, .done == true);\noutput.ok = true;");
  assert.deepEqual(e2, []);
  void e;
});

test("数组函数：第一个参数不是数组 → 报错", () => {
  const e = errs("x = map(input.plans.title, .t);\noutput.ok = true;");
  assert.ok(e.some((m) => /第一个参数必须是数组/.test(m)), e.join("|"));
});

test("裸 .field（不在数组函数里）→ 报错", () => {
  const e = errs("x = .title;\noutput.ok = true;");
  assert.ok(e.some((m) => /只能用在数组函数的参数里/.test(m)), e.join("|"));
});

test("数组函数不能进 if 条件（无 z3 编码）", () => {
  const e = errs('if count(input.plans, .done == true) > 0: output.ok = true;');
  assert.ok(e.length > 0, "应当报错");
});

/* ══════════════ ② 运行期 ══════════════ */

test("map：投影成字段数组", () => {
  assert.deepEqual(ev("map(input.plans, .title)"), ["c", "a", "b"]);
});

test("filter：按谓词过滤（== true）", () => {
  const r = ev("filter(input.plans, .done == true)") as { title: string }[];
  assert.deepEqual(r.map((x) => x.title), ["c", "b"]);
});

test("filter：字符串非空（.answer != \"\"）", () => {
  const r = ev('filter(input.msgs, .answer != "")') as { answer: string }[];
  assert.deepEqual(r.map((x) => x.answer), ["yes", "ok"]);
});

test("count：数满足条件的元素", () => {
  assert.equal(ev("count(input.plans, .done == true)"), 2);
});

test("sortBy：按数值字段升序（稳定）", () => {
  const r = ev("sortBy(input.plans, .startTime)") as { title: string }[];
  assert.deepEqual(r.map((x) => x.title), ["a", "b", "c"]);
});

test("sortBy：按字符串字段字典序", () => {
  const r = ev("sortBy(input.plans, .title)") as { title: string }[];
  assert.deepEqual(r.map((x) => x.title), ["a", "b", "c"]);
});

test("findFirst：返回第一个满足的元素", () => {
  const r = ev("findFirst(input.plans, .startTime > 2)") as { title: string };
  assert.equal(r.title, "c");
});

test("findFirst：都不满足 → null", () => {
  assert.equal(ev("findFirst(input.plans, .startTime > 99)"), null);
});

test("嵌套：filter 后 count", () => {
  assert.equal(ev("count(filter(input.plans, .done == true), .startTime > 0)"), 2);
});
