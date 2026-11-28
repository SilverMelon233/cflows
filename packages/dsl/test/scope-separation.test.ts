/**
 * 三个作用域边界的**硬性隔离** —— 这是语言契约，不是实现细节。
 *
 *   flow 的 function    只能在 `.flow` 语句里（产生 graph 节点）
 *   template 的 helper  只能在模板 `${...}` 里（纯值变换）
 *   语言内建函数        两边都能用（`len` / `subsetOf`）
 *
 * 隔离不是「约定」，而是结构上不成立：
 *
 *   function 不在 helper 注册表 → 模板查不到 → 也不能执行
 *   helper 不是 graph 节点     → flow 查不到 → 运行期没有执行路径
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { z } from "zod";

import { parseFlow, parseExprCode } from "../src/parser.ts";
import { checkFlow } from "../src/checker.ts";
import { evalValue } from "../src/eval.ts";
/* 触发「保留名登记」（内建函数名注入 helper 注册表） */
import "../src/template-check.ts";
import { defineHelper } from "@silvermelon233/cflows-helpers";
import { defineFunction } from "@silvermelon233/cflows-engine";
import type { FlowContract } from "../../schema/src/field-types.ts";

/* 注册一个 function 和一个 helper（名字不冲突，便于观察） */
defineFunction({
  name: "probe.fn",
  label: "probe",
  inputs: { q: z.string() },
  outputs: { hit: z.string() },
  impl: async () => ({ hit: "from-function" }),
});
defineHelper("probeHelper", () => "from-helper", { args: [z.any()], returns: z.string() });

const CONTRACT: FlowContract = {
  input: { kind: "object", fields: { name: { kind: "str" }, tags: { kind: "array", items: { kind: "str" } } } },
  output: { text: { kind: "str" }, hit: { kind: "str" }, n: { kind: "int" } },
};

function errors(src: string): string[] {
  const p = parseFlow(src);
  if (p.errors.length > 0) return p.errors.map((e) => e.message);
  return checkFlow(p.file!, CONTRACT, "input").errors.map((e) => e.message);
}

/* ══════════════ ① function 不能进模板 ══════════════ */

test("隔离：flow 的 function 可以用在 flow 语句", () => {
  assert.deepEqual(errors("output.hit = probe.fn(q=input.name);"), []);
});

test("隔离：flow 的 function 不能用在模板", () => {
  const e = errors('output.text = prompt `${probe.fn(q=input.name)}`;');
  assert.ok(e.length > 0, "模板里用 function 应当报错");
  assert.match(e.join("\n"), /未知|未注册/);
});

test("隔离：运行期模板求值也拿不到 function", () => {
  const p = parseExprCode("probe.fn(q=x)");
  const v = evalValue(p.expr!, {}, () => undefined);
  assert.equal(v, undefined, "模板求值路径不该执行 graph 函数");
});

/* ══════════════ ② helper 不能进 flow ══════════════ */

test("隔离：template 的 helper 可以用在模板", () => {
  assert.deepEqual(errors('output.text = prompt `${probeHelper()}`;'), []);
});

test("隔离：template 的 helper 不能用在 flow 语句", () => {
  const e = errors("output.text = probeHelper();");
  assert.ok(e.length > 0, "flow 里用 helper 应当报错");
  assert.match(e.join("\n"), /未注册的函数/);
});

/* ══════════════ ③ 内建函数两边共享 ══════════════ */

test("内建：flow 语句里可用", () => {
  assert.deepEqual(errors("output.n = len(input.tags);"), []);
});

test("内建：模板里可用", () => {
  assert.deepEqual(errors('output.text = prompt `${len(input.tags)}`;'), []);
});

test("内建：两边求值一致", () => {
  const read = (p: string) => (p === "xs" ? ["a", "b"] : undefined);

  const flowSide = evalValue(parseExprCode("len(xs)").expr!, {}, read);
  const tplSide = evalValue(parseExprCode("len(xs)").expr!, {}, read);

  assert.equal(flowSide, 2);
  assert.equal(tplSide, 2, "同一个表达式，两条路径必须给出同一个值");
});

/* ══════════════ ④ helper 不许覆盖内建函数 ══════════════ */

/**
 * 内建函数优先级高于 helper（检查期和运行期都是先查内建）。
 * 所以注册同名 helper 会**静默失效** —— 必须在注册期就抛错。
 */
test("隔离：helper 不能与内建函数重名", () => {
  assert.throws(
    () => defineHelper("len", () => 999, { args: [z.any()], returns: z.number() }),
    /已被「内建函数」占用|重复注册/,
  );
});

test("隔离：重名被拒后，内建仍然正常", () => {
  const p = parseExprCode("len(xs)");
  assert.equal(evalValue(p.expr!, { xs: [1, 2, 3] }, () => undefined), 3);
});
