/**
 * **类型推导只有一处权威** —— 回归测试。
 *
 * ## 要钉住什么
 *
 * 类型表由 `checkFlow` 的不动点推导算出，收敛后经 `lowerFlow` 冻结进
 * `StoredFlow.fieldTypes`。引擎**只读不算**。
 *
 * 早先这里有两套实现：
 *
 *   checker       不动点 + 类型变量 + 合一   （正确）
 *   engine        单遍扫描、按节点顺序、裸 Map（错误）
 *
 * 两套对同一份 flow 会给出不同结论，实测症状：
 *
 *     b = [];            checker 能从 output.tags 反推出 array<str>
 *     output.tags = b;   引擎单遍扫到 b 时还不知道 → 报「元素类型未定」
 *
 * 于是「源码检查通过、物化失败」，报的却是「定义有误」。
 *
 * ## 现在的不变式
 *
 *   ① `collectFieldTypes` 不存在（引擎层那份已删除）
 *   ② `buildNodes` 只认 `flow.fieldTypes`，缺它就是错，不兜底
 *   ③ lower 冻结的表**包含 lower 自己引入的别名**（`__out.x`）
 */
import { test } from "node:test";
import assert from "node:assert/strict";

import { assembleOk, parseFlow, checkResult, lowerResult } from "../../dsl/test/_helpers.ts";
import { storedToDeclared } from "../src/to-declared.ts";
import * as schema from "@silvermelon233/cflows-schema";
import type { FlowContract } from "../../schema/src/field-types.ts";

const CONTRACT: FlowContract = {
  input: { kind: "object", fields: { q: { kind: "str" } } },
  output: {
    tags: { kind: "array", items: { kind: "str" } },
    text: { kind: "str" },
  },
};

/** 编译一个包，返回 StoredFlow（走真实的装配 → 检查 → lower）。 */
function lowerMain(main: string, plus: { path: string; content: string }[] = []) {
  const asm = assembleOk({ name: "t", files: [{ path: "t.flow", content: main }, ...plus] });
  assert.deepEqual(asm.errors.map((e) => e.message), [], "应当能装配");
  const parsed = parseFlow(asm.source);
  assert.deepEqual(parsed.isErr() ? parsed.error.diagnostics.map((e) => e.message) : [], [], "应当能解析");
  const checked = checkResult(parsed.unwrapOr(null as never), CONTRACT, "input", asm.macros);
  assert.deepEqual(checked.errors.map((e) => e.message), [], "应当通过检查");
  const lowered = lowerResult(parsed.unwrapOr(null as never), { name: "t", checked, macros: asm.macros });
  assert.deepEqual(lowered.errors.map((e) => e.message), [], "应当能 lower");
  return lowered.flow!;
}

test("引擎层不再导出 collectFieldTypes（第二套推导已删除）", () => {
  assert.equal(
    (schema as Record<string, unknown>)["collectFieldTypes"],
    undefined,
    "schema 不该再导出 collectFieldTypes",
  );
});

test("lower 冻结全字段类型表（output 是一整棵树）", () => {
  const flow = lowerMain('output.text = prompt.p;\n', [
    { path: "prompts/p.prompt", content: "hi" },
  ]);
  assert.ok(flow.fieldTypes, "lower 必须冻结类型表");
  /*
   * `output` 只存一个键（整棵树），不再拆成 `output.text` 散键 ——
   * 与 `input` 一致，`output.text` 靠 `resolveInTable` 下钻查。
   */
  const tree = flow.fieldTypes!["output"] as { kind: string; fields?: Record<string, { kind: string }> };
  assert.equal(tree.kind, "object");
  assert.equal(tree.fields?.["text"]?.kind, "str");
  assert.equal(flow.fieldTypes!["prompt.p"]?.kind, "str");
});

test("不再有 __out 别名（output 是虚拟端点，赋值不重定向）", () => {
  const flow = lowerMain('output.text = prompt.p;\n', [
    { path: "prompts/p.prompt", content: "hi" },
  ]);
  /*
   * 早先 `output.text = ...` 被重定向到 `__out.text`，再补一个 output
   * 节点映射回去。现在没有了 —— 写 `output.text` 就是写普通字段。
   */
  assert.equal(flow.fieldTypes!["__out.text"], undefined);
  assert.equal(
    flow.nodes.filter((n) => n.kind === "output").length,
    0,
    "不该再有真正的 output 节点",
  );
});

test("空数组能从目标反推元素类型（不动点，不是单遍）", () => {
  /*
   * 这是两套实现分歧的经典案例：`b = []` 单独看推不出元素类型，
   * 但 `output.tags = b` 把目标类型（array<str>）反推回 b。
   *
   * 单遍扫描做不到（扫到 b 时 output 还没处理），不动点能做到。
   */
  const flow = lowerMain("b = [];\noutput.tags = b;\n");
  const tree = flow.fieldTypes!["output"] as {
    kind: string;
    fields?: Record<string, { kind: string; items?: { kind: string } }>;
  };
  const tags = tree.fields?.["tags"];
  assert.equal(tags?.kind, "array");
  assert.equal(tags?.items?.kind, "str", "元素类型必须从目标反推出来");
});

test("顺序颠倒也能推导（y = x; x = prompt.p）", () => {
  const flow = lowerMain("y = x;\nx = prompt.p;\noutput.text = y;\n", [
    { path: "prompts/p.prompt", content: "hi" },
  ]);
  assert.equal(flow.fieldTypes!["y"]?.kind, "str");
});

test("缺 fieldTypes 的定义 → 物化明确报错，不兜底重算", () => {
  const flow = lowerMain('output.text = prompt.p;\n', [
    { path: "prompts/p.prompt", content: "hi" },
  ]);
  const { fieldTypes: _drop, ...without } = flow;
  const d = storedToDeclared(without as typeof flow, { contract: CONTRACT });
  assert.ok(d.isErr(), "没有类型表不该能物化");
  assert.match(d.error, /没有 fieldTypes/);
});

test("带 fieldTypes 的定义 → 正常物化", () => {
  const flow = lowerMain('output.text = prompt.p;\n', [
    { path: "prompts/p.prompt", content: "hi" },
  ]);
  const d = storedToDeclared(flow, { contract: CONTRACT });
  assert.ok(d.isOk(), d.isErr() ? d.error : "");
});
