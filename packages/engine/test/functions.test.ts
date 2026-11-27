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

  const got = getFunction("test.add");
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
