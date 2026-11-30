/**
 * **函数调用上禁止取字段** —— `a = f(x).b` 是错误写法。
 *
 * ## 为什么
 *
 * 「一条赋值只产出一个值」是这个语言的统一约定（一条语句 ↔ 一个节点）。
 * `f(x).b` 把「调用」和「取字段」压进一条语句：
 *
 *   读的人看不出这里有两个语义动作
 *   lower 的输出键映射要跟着下钻（运行期按输出键取值）
 *   多层 `f(x).a.b` 还要在类型推导 / 求值里逐层走
 *
 * 统一形态是两步：
 *
 *     a = f(x);     ← 一步：调用，产出一个值
 *     b = a.b;      ← 一步：取字段
 *
 * 所以需要「多字段结果」的函数应当**返回一个对象**（单输出），
 * 调用方赋值后用 `.字段` 取。这也是 `screen.assign` 的形态。
 *
 * ## helper 是例外
 *
 * 模板 `${...}` 里没有赋值语句，`${basic(p).city}` 是取 helper 返回
 * 对象字段的**唯一**写法。它不是 flow 语句、不产生节点，所以不受这条
 * 规则约束（由 scope-separation 那组测试覆盖）。
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { z } from "zod";

import { parseFlow } from "../src/parser.ts";
import { checkFlow } from "../src/checker.ts";
import { lowerFlow } from "../src/lower.ts";
import { defineFunction } from "@silvermelon233/cflows-engine";
import type { FlowContract } from "../../schema/src/field-types.ts";

/** 单输出「标量」函数：输出键 `messages`。 */
defineFunction({
  name: "np.single",
  label: "单输出标量",
  inputs: { q: z.string() },
  outputs: { messages: z.array(z.string()) },
  impl: async () => ({ messages: [] }),
});

/**
 * 单输出「对象」函数：唯一的输出键 `result` 是一个对象。
 *
 * 这是「需要多字段结果」时的正确形态 —— 调用方 `r = np.screen(...)`
 * 之后用 `r.rows` / `r.count` 取字段。
 */
defineFunction({
  name: "np.screen",
  label: "单输出对象",
  inputs: { q: z.string() },
  outputs: {
    result: z.object({
      rows: z.array(z.string()),
      count: z.number().int(),
    }),
  },
  impl: async () => ({ result: { rows: [], count: 0 } }),
});

/** 旧式多输出函数（`a, b = f(...)`），保留兼容。 */
defineFunction({
  name: "np.multi",
  label: "多输出",
  inputs: { q: z.string() },
  outputs: { rows: z.array(z.string()), count: z.number().int() },
  impl: async () => ({ rows: [], count: 0 }),
});

const CONTRACT: FlowContract = {
  input: { kind: "object", fields: { q: { kind: "str" } } },
  output: {
    text: { kind: "array", items: { kind: "str" } },
    rows: { kind: "array", items: { kind: "str" } },
    count: { kind: "int" },
  },
};

/** 先 check 再 lower —— lower 需要 checker 产出的类型表。 */
function lowerOpts(file: NonNullable<ReturnType<typeof parseFlow>["file"]>) {
  const checked = checkFlow(file, CONTRACT, "input");
  return { name: "no_projection", checked } as const;
}

/** 收集错误文本（含 hint —— 修复建议常写在 hint 里）。 */
function errors(src: string): string[] {
  const p = parseFlow(src);
  if (p.errors.length > 0) return p.errors.map((e) => e.message);
  return checkFlow(p.file!, CONTRACT, "input").errors.map(
    (e) => `${e.message}${e.hint ? `\n${e.hint}` : ""}`,
  );
}

/* ══════════════ ① 投影被禁止 ══════════════ */

test("禁止：单输出函数后取字段", () => {
  const e = errors("output.text = np.single(q=input.q).messages;");
  assert.ok(e.length > 0, "f(...).b 应当报错");
  assert.match(e.join("\n"), /不能直接取字段/);
  /* 提示里要给出正确写法 */
  assert.match(e.join("\n"), /先赋值再取字段/);
});

test("禁止：对象输出函数后取字段（即使只有一层）", () => {
  const e = errors("output.rows = np.screen(q=input.q).result.rows;");
  /* 多层投影在语法层就失败 */
  const p = parseFlow("output.rows = np.screen(q=input.q).result.rows;");
  assert.equal(p.file, null, "f(...).a.b 不该被解析");
  assert.ok(p.errors.length > 0 || e.length > 0);
});

test("禁止：多输出函数后取字段", () => {
  const e = errors("output.rows = np.multi(q=input.q).rows;");
  assert.ok(e.length > 0);
  assert.match(e.join("\n"), /不能直接取字段/);
});

test("禁止：多层投影在语法层就失败", () => {
  const p = parseFlow("output.rows = np.multi(q=input.q).a.b;");
  assert.equal(p.file, null, "f(...).a.b 不该被解析");
  assert.ok(p.errors.length > 0);
});

/* ══════════════ ② 正确的两步形态 ══════════════ */

test("允许：赋值成对象，再取字段", () => {
  const e = errors(
    ["r = np.screen(q=input.q);", "output.rows = r.rows;", "output.count = r.count;"].join("\n"),
  );
  assert.deepEqual(e, []);
});

test("允许：左侧带路径（a.c = f(b)）—— 这才是推荐的单输出写法", () => {
  /* 输出键是 messages，左侧是一个路径 output.text：直接按位置绑定 */
  const e = errors("output.text = np.single(q=input.q);");
  assert.deepEqual(e, []);
});

test("允许：局部变量接对象，再逐字段写出去", () => {
  const e = errors(
    [
      "r = np.screen(q=input.q);",
      "output.rows = r.rows;",
      "output.count = r.count;",
    ].join("\n"),
  );
  assert.deepEqual(e, []);
});

test("允许：单输出直接赋值（左侧名字不必等于输出键）", () => {
  /* 输出的键是 messages，左侧写成 text —— 单输出按位置绑定 */
  const e = errors("output.text = np.single(q=input.q);");
  assert.deepEqual(e, []);
});

test("允许：多输出按名字解包（兼容保留）", () => {
  const e = errors("rows, count = np.multi(q=input.q);\noutput.rows = rows;\noutput.count = count;");
  assert.deepEqual(e, []);
});

/* ══════════════ ③ 单输出的边界 ══════════════ */

test("多目标接单输出 → 报「只有 1 个输出」", () => {
  const e = errors("a, b = np.single(q=input.q);");
  assert.ok(e.length > 0);
  assert.match(e.join("\n"), /只有 1 个输出/);
});

test("多输出用单目标接 → 明确报错，不静默", () => {
  const e = errors("output.rows = np.multi(q=input.q);");
  assert.ok(e.length > 0, "不能静默通过（运行期会报输出无映射）");
  assert.match(e.join("\n"), /输出个数不符|解包/);
});

/* ══════════════ ④ lower：输出键必须是真的输出键 ══════════════ */

test("lower：单输出写到别的字段时，映射键仍是函数输出键", () => {
  const p = parseFlow("output.text = np.single(q=input.q);");
  assert.equal(p.errors.length, 0);
  const r = lowerFlow(p.file!, lowerOpts(p.file!));
  assert.equal(r.errors.length, 0, r.errors.map((e) => e.message).join(" | "));

  const fn = r.flow!.nodes.find((n) => n.kind === "function") as
    | { to?: Record<string, string> }
    | undefined;
  assert.ok(fn, "应当产生 function 节点");
  /*
   * 关键：键是 `messages`（函数输出键），值是左侧字段 `output.text`。
   * 若键误用左侧名字 `text`，运行期 `r.value.text` 会是 undefined，
   * 且输出键 `messages` 没有映射 → 直接报错。
   */
  /*
   * 键仍是函数输出键 `messages`，值是左侧字段 `output.text`。
   *
   * `output` 现在是虚拟端点 —— 不再重定向到 `__out.text`，
   * 所以这里直接是 `output.text`。
   */
  assert.deepEqual(fn.to, { messages: "output.text" });
});

test("lower：对象输出函数写到局部变量", () => {
  const p = parseFlow("r = np.screen(q=input.q);\noutput.rows = r.rows;\noutput.count = r.count;");
  assert.equal(p.errors.length, 0);
  const r = lowerFlow(p.file!, lowerOpts(p.file!));
  assert.equal(r.errors.length, 0, r.errors.map((e) => e.message).join(" | "));
  const fn = r.flow!.nodes.find((n) => n.kind === "function") as
    | { to?: Record<string, string> }
    | undefined;
  assert.deepEqual(fn.to, { result: "r" });
});

test("lower：多输出按名字映射", () => {
  const p = parseFlow("rows, count = np.multi(q=input.q);\noutput.rows = rows;\noutput.count = count;");
  assert.equal(p.errors.length, 0);
  const r = lowerFlow(p.file!, lowerOpts(p.file!));
  assert.equal(r.errors.length, 0, r.errors.map((e) => e.message).join(" | "));
  const fn = r.flow!.nodes.find((n) => n.kind === "function") as
    | { to?: Record<string, string> }
    | undefined;
  assert.deepEqual(fn.to, { rows: "rows", count: "count" });
});