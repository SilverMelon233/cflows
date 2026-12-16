/**
 * **函数字面量实参（配置值）** —— flow 里直接给函数参数写常量。
 *
 * ## 要验证什么
 *
 *   fn.cfg(timeout=30, others={a: 1, b: {c: "x", d: "y"}})
 *
 * 1. checker：int→float 放宽、object 递归类型检查
 * 2. lower：字面量进 function 节点的 `literal` 映射（不进 `from`）
 * 3. 运行期：`runFunction` **优先用 literal**，没映射字段的参数拿到常量
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { ok } from "neverthrow";
import { z } from "zod";

import { parseFlow, checkResult, lowerResult } from "../../dsl/test/_helpers.ts";
/*
 * 必须用 `@silvermelon233/cflows-engine`（dist）注册/物化 —— dsl 的 checker 内部
 * 也是从这个包路径解析注册表。用 `../src/...`（源码）会是另一个模块实例，
 * checker 查不到（报「未注册的函数」）。
 */
import { defineFunction, storedToDeclared, runDeclaredFlow } from "@silvermelon233/cflows-engine";

/* 捕获 impl 实际收到的入参 */
let captured: Record<string, unknown> | null = null;

defineFunction({
  name: "lit.cfg",
  label: "配置测试",
  description: "接收标量与 object 配置",
  inputs: {
    timeout: z.number().nullish(),
    ratio: z.number().nullish(),
    others: z
      .object({ a: z.number(), b: z.object({ c: z.string(), d: z.string() }) })
      .nullish(),
  },
  outputs: { r: z.string() },
  impl: async (input) => {
    captured = input as Record<string, unknown>;
    return ok({ r: "done" });
  },
});

const CONTRACT: any = {
  input: { kind: "object", fields: {} },
  output: { text: { kind: "str" } },
};

/** 编译到 StoredFlow。 */
function lower(src: string) {
  const parsed = parseFlow(src);
  assert.ok(parsed.isOk(), "应能解析");
  const checked = checkResult(parsed.value, CONTRACT, "input");
  const lowered = lowerResult(parsed.value, { name: "t", checked });
  return { checked, lowered };
}

test("checker：int 字面量传给 z.number()（float）通过；object 递归类型正确", () => {
  const { checked } = lower(
    'res = lit.cfg(timeout=30, ratio=0.5, others={a: 1, b: {c: "x", d: "y"}});\noutput.text = res;',
  );
  assert.deepEqual(
    checked.errors.map((e) => e.message).filter((m) => !m.includes("input")),
    [],
    "合法配置应无类型错误",
  );
});

test("checker：object 缺字段 / 嵌套类型错 → 报类型不符", () => {
  const miss = lower('res = lit.cfg(others={a: 1, b: {c: "x"}});\noutput.text = res;').checked;
  assert.ok(miss.errors.some((e) => /others 类型不符/.test(e.message)), "缺 d 应报错");

  const bad = lower('res = lit.cfg(others={a: "s", b: {c: "x", d: "y"}});\noutput.text = res;').checked;
  assert.ok(bad.errors.some((e) => /others 类型不符/.test(e.message)), "a 应为数字应报错");

  const badTimeout = lower('res = lit.cfg(timeout="bad");\noutput.text = res;').checked;
  assert.ok(badTimeout.errors.some((e) => /timeout 类型不符/.test(e.message)));
});

test("lower：字面量进 function 节点的 literal，不进 from", () => {
  const { lowered } = lower(
    'res = lit.cfg(timeout=30, others={a: 1, b: {c: "x", d: "y"}});\noutput.text = res;',
  );
  assert.deepEqual(lowered.errors.map((e) => e.message), [], "应能 lower");
  const fn = lowered.flow!.nodes.find((n: any) => n.kind === "function") as any;
  assert.ok(fn, "应有 function 节点");
  assert.deepEqual(fn.literal, { timeout: 30, others: { a: 1, b: { c: "x", d: "y" } } });
  assert.deepEqual(fn.from, {}, "字面量参数不进 from");
});

test("运行期：impl 收到字面量配置值", async () => {
  captured = null;
  const { lowered } = lower(
    'res = lit.cfg(timeout=30, others={a: 1, b: {c: "x", d: "y"}});\noutput.text = res;',
  );
  const decl = storedToDeclared(lowered.flow!);
  assert.ok(decl.isOk(), decl.isErr() ? decl.error : "");
  const res = await runDeclaredFlow(decl.value, {}, { ctx: {}, renderPrompt: (n: any) => n.template });
  assert.ok(res.isOk(), res.isErr() ? JSON.stringify(res.error) : "");
  assert.deepEqual(captured, { timeout: 30, ratio: null, others: { a: 1, b: { c: "x", d: "y" } } });
});
