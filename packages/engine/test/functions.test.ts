/**
 * 函数注册表：注册与**完整信息查询**。
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { z } from "zod";
import { ok } from "neverthrow";

import {
  defineFunction,
  getFunction,
  hasFunction,
  listFunctions,
  functionNames,
  functionResolver,
  functionRegistryVersion,
  clearFunctions,
  registerFunction,
} from "../src/functions.ts";

test("defineFunction：注册后能查到完整信息", () => {
  clearFunctions();
  const fn = defineFunction({
    name: "test.add",
    label: "加法",
    description: "把两个数相加",
    inputs: { a: z.number(), b: z.number() },
    outputs: { sum: z.number() },
    impl: async (input) => ok({ sum: Number(input.a) + Number(input.b) }),
  });

  /* 返回值保留精确签名 */
  assert.equal(typeof fn.impl, "function");
  assert.equal(fn.name, "test.add");

  assert.equal(hasFunction("test.add"), true);

  const got = getFunction("test.add").unwrapOr(null as never);
  assert.ok(got);
  assert.equal(got!.label, "加法");
  assert.deepEqual(Object.keys(got!.inputs), ["a", "b"]);
  assert.deepEqual(Object.keys(got!.outputs), ["sum"]);
});

test("defineFunction：重名抛错（不静默覆盖）", () => {
  clearFunctions();
  defineFunction({
    name: "test.dup",
    label: "x",
    description: "x",
    inputs: {},
    outputs: {},
    impl: async () => ok({}),
  });
  assert.throws(
    () =>
      defineFunction({
        name: "test.dup",
        label: "y",
        description: "y",
        inputs: {},
        outputs: {},
        impl: async () => ok({}),
      }),
    /重复注册/,
  );
});

test("listFunctions：返回全部（含名字），按名字排序", () => {
  clearFunctions();
  for (const n of ["test.b", "test.a", "test.c"]) {
    defineFunction({
      name: n,
      label: n,
      description: n,
      inputs: {},
      outputs: {},
      impl: async () => ok({}),
    });
  }
  const list = listFunctions();
  assert.deepEqual(list.map((f) => f.name), ["test.a", "test.b", "test.c"]);
  /* 每项都带完整声明 */
  for (const f of list) {
    assert.equal(typeof f.label, "string");
    assert.equal(typeof f.description, "string");
    assert.equal(typeof f.impl, "function");
    assert.ok(f.inputs && f.outputs);
  }
});

test("functionNames / functionResolver / version", () => {
  clearFunctions();
  const before = functionRegistryVersion();
  defineFunction({
    name: "test.v",
    label: "v",
    description: "v",
    inputs: {},
    outputs: {},
    impl: async () => ok({}),
  });
  assert.equal(functionRegistryVersion(), before + 1);
  assert.deepEqual(functionNames(), ["test.v"]);

  const resolve = functionResolver();
  assert.ok(resolve("test.v"));
  assert.equal(resolve("nope"), undefined);
});

test("defineFunction：入参含 z.any() 会被拒（类型推导会失效）", () => {
  clearFunctions();
  assert.throws(
    () =>
      defineFunction({
        name: "test.loose",
        label: "x",
        description: "x",
        inputs: { v: z.any() },
        outputs: {},
        impl: async () => ok({}),
      } as never),
    /any|unknown|模糊|泛/,
  );
});

test("registerFunction：底层原语可绕过校验（内部用）", () => {
  clearFunctions();
  registerFunction("test.raw", {
    label: "raw",
    description: "raw",
    inputs: {},
    outputs: {},
    impl: async () => ok({}),
  });
  assert.equal(hasFunction("test.raw"), true);
});

/* ══════════════ isEmpty 算子的运行期语义 ══════════════ */

/**
 * 回归：`isEmpty` 曾经**恒返回 false**。
 *
 * 根因在 `evalLeaf`：它取 `operandOf(c)`，而 `isEmpty` 是 `arity:"none"`
 * （无右操作数）→ operand 是 `undefined` → `accepts(undefined)` 恒 false
 * → 条件永远不成立。所以 `if tags isEmpty` 无论数组空不空都走 else。
 *
 * 这类 bug 只能靠**运行期**测试发现 —— 编译期一切正常。
 */
import { evalCondition } from "../../schema/src/cond.ts";

test("isEmpty：空数组为真", () => {
  const c = { field: "tags", op: "isEmpty" } as never;
  assert.equal(evalCondition(c, () => []), true);
});

test("isEmpty：有元素为假", () => {
  const c = { field: "tags", op: "isEmpty" } as never;
  assert.equal(evalCondition(c, () => ["a"]), false);
});

test("isEmpty：空串为真", () => {
  const c = { field: "s", op: "isEmpty" } as never;
  assert.equal(evalCondition(c, () => ""), true);
});

test("isEmpty：非空串为假", () => {
  const c = { field: "s", op: "isEmpty" } as never;
  assert.equal(evalCondition(c, () => "x"), false);
});

test("isEmpty：null 视为空", () => {
  const c = { field: "s", op: "isEmpty" } as never;
  assert.equal(evalCondition(c, () => null), true);
});
