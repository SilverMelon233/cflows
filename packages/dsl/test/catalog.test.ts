/**
 * **函数目录**（编辑器「函数参考」面板的数据来源）。
 *
 * 验证四类可调用项都能被正确聚合，且各带输入/输出类型：
 *
 *   builtin   语言内建（len/join/slice…）
 *   array     数组高阶（map/filter/sortBy…）
 *   function  宿主注册函数
 *   helper    模板 helper
 *   外加 promptfn（从 `.promptfn` 源码提取）
 */
import { test } from "node:test";
import assert from "node:assert/strict";

import { buildCatalog, extractPromptFns } from "../src/catalog.ts";
import { defineFunction } from "@silvermelon233/cflows-engine";
import { defineHelper } from "@silvermelon233/cflows-helpers";
import { z } from "zod";

defineFunction({
  name: "catTest.search",
  label: "检索",
  description: "检索案例",
  inputs: { q: z.string(), n: z.number().nullish() },
  outputs: { items: z.array(z.object({ id: z.string() })) },
  impl: async () => ({ ok: true, value: { items: [] } } as never),
});

defineHelper("catTestFmt", (s: string) => s, {
  args: [z.string()],
  returns: z.string(),
} as never);

test("目录：内建函数带参数与返回类型", () => {
  const cat = buildCatalog();
  const len = cat.find((e) => e.name === "len" && e.group === "builtin");
  assert.ok(len, "应有 len");
  assert.equal(len!.returns, "int");
  assert.equal(len!.params.length, 1);
  assert.ok(len!.summary.length > 0, "应有说明");
});

test("目录：数组高阶函数齐全", () => {
  const names = buildCatalog()
    .filter((e) => e.group === "array")
    .map((e) => e.name)
    .sort();
  assert.deepEqual(names, ["count", "filter", "findFirst", "findIndex", "map", "sortBy"]);
});

test("目录：注册函数带输入/输出类型", () => {
  const f = buildCatalog().find((e) => e.name === "catTest.search");
  assert.ok(f, "应有注册函数");
  assert.equal(f!.group, "function");
  assert.equal(f!.scope, "flow", "注册函数只能在 flow 用");
  assert.equal(f!.params.length, 2);
  /* 参数类型是 FieldType 渲染串 */
  assert.match(f!.params[0]!.type, /str/);
  assert.match(f!.returns, /array</);
});

test("目录：helper 只能在 prompt 用，带返回类型", () => {
  const h = buildCatalog().find((e) => e.name === "catTestFmt");
  assert.ok(h);
  assert.equal(h!.group, "helper");
  assert.equal(h!.scope, "prompt");
  assert.equal(h!.returns, "str");
});

test("promptfn：从源码提取名字 + 绑定类型解析", () => {
  const src =
    "promptfn courseTotal(c: input.course):\n  '''x'''\n\n" +
    "promptfn courseNames(c: input.course) -> input.course.names:\n  \"${c.names}\"\n";
  const pfs = extractPromptFns(src, (p) =>
    p === "input.course" ? "object" : p === "input.course.names" ? "array<str>" : null,
  );
  assert.equal(pfs.length, 2);
  const total = pfs.find((p) => p.name === "courseTotal")!;
  assert.equal(total.returns, "str", "无返回绑定的 promptfn 返回 str");
  assert.match(total.params[0]!.type, /object.*input\.course/);
  const names = pfs.find((p) => p.name === "courseNames")!;
  assert.equal(names.returnBind, "input.course.names");
  assert.match(names.returns, /array<str>.*input\.course\.names/);
});

test("promptfn：解析失败时返回空数组（不抛）", () => {
  assert.deepEqual(extractPromptFns("这不是合法 promptfn"), []);
});
