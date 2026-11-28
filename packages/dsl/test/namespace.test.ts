/**
 * **全局名空间**：所有名字共用一张表，不允许冲突。
 *
 * ## 这条规则防的是什么
 *
 * 名字来自四个互不相干的地方：
 *
 *   内建函数      len / subsetOf
 *   宿主 function  kb.search
 *   宿主 helper    fmtDate
 *   模板关键字     if / for / else / endif / endfor
 *   用户字段       len = 1   ← 这条最容易被忽略
 *
 * 早先它们分布在四个独立注册表里，重名**完全不管**。后果都是同一种：
 *
 *   defineFunction("len", …)   检查期和运行期都先查内建 → 注册的永远不跑
 *   defineHelper("len", …)     同上
 *   defineHelper("if", …)      模板解析器先当块标签消费 → 永远不跑
 *   len = 1;                   `len(x)` 到底是字段还是函数？语义含糊
 *
 * 「注册了但永远不生效」不会报错、不会崩，只是行为悄悄变成另一套 ——
 * 这是最难排查的一类 bug。所以一律在**注册期/检查期**直接拒。
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { z } from "zod";

import { parseFlow } from "../src/parser.ts";
import { checkFlow } from "../src/checker.ts";
/* 触发模板关键字登记 */
import "../src/template-ast.ts";
import { defineHelper } from "@silvermelon233/cflows-helpers";
import { defineFunction } from "@silvermelon233/cflows-engine";
import {
  ownerOf,
  claimName,
  isValidName,
} from "@silvermelon233/cflows-schema";
import type { FlowContract } from "../../schema/src/field-types.ts";

/* ══════════════ 一、注册期：跨类别冲突 ══════════════ */

test("名空间：function 不能占用内建函数名", () => {
  assert.throws(
    () =>
      defineFunction({
        name: "len",
        label: "x",
        inputs: {},
        outputs: { v: z.string() },
        impl: async () => ({ v: "" }),
      }),
    /已被「内建函数」占用/,
  );
});

test("名空间：helper 不能占用内建函数名", () => {
  assert.throws(
    () => defineHelper("subsetOf", () => true, { args: [z.any()], returns: z.boolean() }),
    /已被「内建函数」占用/,
  );
});

test("名空间：helper 不能占用模板关键字", () => {
  for (const kw of ["if", "for", "else", "endif", "endfor"]) {
    assert.throws(
      () => defineHelper(kw, () => "", { args: [], returns: z.string() }),
      /已被「模板关键字」占用|不合法/,
      `helper 不该能叫 ${kw}`,
    );
  }
});

test("名空间：function 不能占用模板关键字", () => {
  assert.throws(
    () =>
      defineFunction({
        name: "for",
        label: "x",
        inputs: {},
        outputs: { v: z.string() },
        impl: async () => ({ v: "" }),
      }),
    /已被「模板关键字」占用|不合法/,
  );
});

/** helper 与 function 同名 —— 两者都在用，语义必然含糊。 */
test("名空间：helper 与 function 不能同名", () => {
  defineFunction({
    name: "shared.name",
    label: "x",
    inputs: {},
    outputs: { v: z.string() },
    impl: async () => ({ v: "" }),
  });
  /* `shared.name` 含点，helper 本来就不允许 —— 换裸名测跨类别 */
  defineFunction({
    name: "bareFn",
    label: "x",
    inputs: {},
    outputs: { v: z.string() },
    impl: async () => ({ v: "" }),
  });
  assert.throws(
    () => defineHelper("bareFn", () => "", { args: [], returns: z.string() }),
    /已被「函数」占用/,
  );
});

/* ══════════════ 二、名字形态 ══════════════ */

test("名空间：helper 不能含点（模板会当路径分隔符）", () => {
  assert.throws(
    () => defineHelper("a.b", () => "", { args: [], returns: z.string() }),
    /不合法|路径分隔符/,
  );
});

test("名空间：function 允许点分", () => {
  assert.doesNotThrow(() =>
    defineFunction({
      name: "kb.search",
      label: "x",
      inputs: {},
      outputs: { v: z.string() },
      impl: async () => ({ v: "" }),
    }),
  );
});

test("名空间：形态判定", () => {
  assert.equal(isValidName("kb.search", "function"), true);
  assert.equal(isValidName("a.b", "helper"), false);
  assert.equal(isValidName("len", "helper"), true);
  assert.equal(isValidName("1bad", "helper"), false);
  assert.equal(isValidName("has-dash", "helper"), false);
});

/* ══════════════ 三、编译期：字段名冲突 ══════════════ */

const CONTRACT: FlowContract = {
  input: { kind: "object", fields: { name: { kind: "str" } } },
  output: { text: { kind: "str" } },
};

function errors(src: string): string[] {
  const p = parseFlow(src);
  if (p.errors.length > 0) return p.errors.map((e) => e.message);
  return checkFlow(p.file!, CONTRACT, "input").errors.map((e) => e.message);
}

/** `len = 1` 会让 `len(x)` 的语义含糊（字段？内建函数？）。 */
test("名空间：字段不能与内建函数同名", () => {
  const e = errors("len = 1;\noutput.text = prompt `x`;");
  assert.ok(e.length > 0, "字段名 len 应当被拒");
  assert.match(e.join("\n"), /已被「内建函数」占用/);
});

test("名空间：字段不能与模板关键字同名", () => {
  /*
   * 用 `endfor` 而不是 `if` —— `if` / `else` 同时是 **flow 语句关键字**，
   * 在解析阶段就被拦住（更早一层保护，测不到名空间这一层）。
   * `endfor` / `endif` 只在模板层有意义，才是这条规则真正要拦的。
   */
  const e = errors("endfor = 1;\noutput.text = prompt `x`;");
  assert.ok(e.length > 0);
  assert.match(e.join("\n"), /已被「模板关键字」占用/);
});

test("名空间：字段不能与已注册 function 同名", () => {
  const e = errors("bareFn = 1;\noutput.text = prompt `x`;");
  assert.ok(e.length > 0);
  assert.match(e.join("\n"), /已被「函数」占用/);
});

test("名空间：字段不能与已注册 helper 同名", () => {
  defineHelper("someHelper", () => "", { args: [], returns: z.string() });
  const e = errors("someHelper = 1;\noutput.text = prompt `x`;");
  assert.ok(e.length > 0);
  assert.match(e.join("\n"), /已被「模板 helper」占用/);
});

/** 只查根段：`planning.type` 占的是 `planning`，`.type` 只是结构。 */
test("名空间：点分字段只校验根段", () => {
  assert.deepEqual(errors("planning = 1;\noutput.text = prompt `x`;"), []);
});

/* ══════════════ 四、合法性不受影响 ══════════════ */

test("名空间：普通字段名不受影响", () => {
  for (const name of ["planning", "ok", "myFlag", "_x", "x1"]) {
    assert.deepEqual(
      errors(`${name} = 1;\noutput.text = prompt \`x\`;`),
      [],
      `${name} 应当合法`,
    );
  }
});

test("名空间：登记后归属可查", () => {
  assert.equal(ownerOf("len"), "builtin");
  assert.equal(ownerOf("if"), "template-keyword");
  assert.equal(ownerOf("bareFn"), "function");
  assert.equal(ownerOf("someHelper"), "helper");
  assert.equal(ownerOf("somethingNeverRegistered"), undefined);
});

test("名空间：claimName 返回冲突而不抛（供编译期收集诊断）", () => {
  const c = claimName("len", "variable");
  assert.ok(c, "应当返回冲突");
  assert.equal(c!.existing, "builtin");
  assert.equal(c!.incoming, "variable");
});