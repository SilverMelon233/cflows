/**
 * helper 注册表：注册与**完整信息查询**。
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { z } from "zod";

import {
  defineHelper,
  getHelper,
  hasHelper,
  listHelpers,
  helperNames,
  helperSignature,
  helperTypesAll,
  helperMap,
  helperTypeOf,
} from "../src/registry.ts";

test("defineHelper：注册后能查到完整信息（name + fn + types）", () => {
  const fn = defineHelper("t_len", (v: unknown): number => {
    if (Array.isArray(v)) return v.length;
    if (typeof v === "string") return v.length;
    return 0;
  }, { args: [z.unknown()], returns: z.number() });

  /* 返回值保留精确签名 */
  assert.equal(fn("abc"), 3);

  assert.equal(hasHelper("t_len"), true);

  const h = getHelper("t_len").unwrapOr(null as never);
  assert.ok(h);
  assert.equal(h!.name, "t_len");
  assert.equal(typeof h!.fn, "function");
  assert.equal(h!.types.args.length, 1);
  assert.ok(h!.types.returns);
});

test("listHelpers：返回全部（按名字排序），每项都带 fn 与 types", () => {
  defineHelper("t_b", () => 1, { args: [], returns: z.number() });
  defineHelper("t_a", () => 2, { args: [], returns: z.number() });

  const list = listHelpers();
  const names = list.map((h) => h.name);
  assert.ok(names.includes("t_a") && names.includes("t_b"));
  /* 排序稳定 */
  const sorted = [...names].sort((a, b) => a.localeCompare(b));
  assert.deepEqual(names, sorted);
  for (const h of list) {
    assert.equal(typeof h.fn, "function");
    assert.ok(h.types && Array.isArray(h.types.args));
  }
});

test("helperSignature：生成可读签名（文档/提示用）", () => {
  defineHelper("t_join", (_l: unknown, _s?: unknown): string => "", {
    args: [z.array(z.string()), z.string()],
    returns: z.string(),
  });
  const sig = helperSignature("t_join").unwrapOr("");
  assert.ok(sig);
  assert.match(sig!, /^t_join\(arg1: .*, arg2: .*\) -> /);
  assert.ok(helperSignature("不存在").isErr(), "未注册的 helper 应当返回 Err");
});

test("helperSignature：变长参数显示为 ...rest", () => {
  defineHelper("t_rest", (): boolean => true, {
    args: [z.boolean()],
    rest: z.boolean(),
    returns: z.boolean(),
  });
  assert.match(helperSignature("t_rest").unwrapOr(""), /\.\.\.rest/);
});

test("defineHelper：返回类型不能是 any / unknown（否则类型推导失效）", () => {
  assert.throws(
    () => defineHelper("t_bad", () => null, { args: [], returns: z.any() }),
    /any|unknown|模糊|泛/,
  );
});

test("defineHelper：重名抛错（不静默覆盖）", () => {
  defineHelper("t_once", () => 1, { args: [], returns: z.number() });
  assert.throws(
    () => defineHelper("t_once", () => 2, { args: [], returns: z.number() }),
    /重复注册/,
  );
});

test("helperNames / helperTypesAll / helperMap / helperTypeOf 一致", () => {
  defineHelper("t_x", () => 1, { args: [], returns: z.number() });

  assert.ok(helperNames().includes("t_x"));
  assert.ok(helperTypesAll().has("t_x"));
  assert.equal(typeof helperMap()["t_x"], "function");
  assert.equal(helperTypeOf("t_x").unwrapOr(null as never).args.length, 0);
});
