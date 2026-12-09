/**
 * **所有参数都是 nullish**：`key: null` ≡ 不传 key，缺省服务端填 null。
 *
 * 回归：0.1.5 曾用 `_zod.def.optin` 判可选，但 zod v4 没有该字段 →
 * 可选参数被误判为必需 → 不传就编译失败。现在统一 nullish，不再有必填。
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { defineFunction, fnNode, checkFnMapping } from "../src/fn.ts";
import { z } from "zod";

const fn = defineFunction({
  name: "opt_probe",
  label: "opt",
  description: "test",
  inputs: { requiredish: z.string(), maybe: z.string().nullish() },
  outputs: { out: z.string() },
  impl: async (input) => ({ ok: true, value: { out: JSON.stringify(input) } } as never),
});

test("fnNode：少传任意参数都不报缺参", () => {
  // 只映射 requiredish，maybe 不传
  const node = fnNode({ id: "n1", fn, from: { requiredish: "a.b" }, out: { out: "x.out" } });
  assert.deepEqual(checkFnMapping(node), []);
});

test("fnNode：完全不映射任何参数也不报缺参", () => {
  const node = fnNode({ id: "n2", fn, from: {}, out: { out: "x.out" } });
  assert.deepEqual(checkFnMapping(node), []);
});

test("fnNode：映射了不存在的参数仍抛错", () => {
  assert.throws(
    () => fnNode({ id: "n3", fn, from: { nope: "a.b" } as never, out: { out: "x.out" } }),
    /没有参数 nope|不存在的入参 nope/,
  );
});
