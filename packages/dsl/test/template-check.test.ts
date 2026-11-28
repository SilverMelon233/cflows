/**
 * **模板检查**是一个独立单元。
 *
 * ## 与 flow 编译的关系
 *
 *   第一遍   flow 编译 → 完整字段类型表
 *   第二遍   拿这张表逐个检查 prompt 模板
 *
 * 两者互不影响：模板检查**只读**类型表，不改、不产生节点。所以：
 *
 *   - 编辑器改一个 prompt 正文，可以只跑模板检查（`checkTemplateBody`）
 *   - flow 编译不依赖模板检查也能独立完成
 *   - 总检察 = 两者组合（`checkFlow` 内部就是这么做）
 *
 * 这个文件**直接调 `checkTemplateBody`**，不经过 flow 编译 —— 这本身
 * 就是「独立单元」的证据。
 */
import { test } from "node:test";
import assert from "node:assert/strict";

import { checkTemplateBody } from "../src/template-check.ts";
import { defineHelper } from "@silvermelon233/cflows-helpers";
import { z } from "zod";
import type { FieldType } from "../../schema/src/field-types.ts";
import { typeAtPathTolerant } from "../../schema/src/field-path.ts";

/* 注册两个测试 helper（必须在 import 后、用前） */
defineHelper("tplUpper", (s: unknown): string => String(s ?? "").toUpperCase(), {
  args: [z.string()],
  returns: z.string(),
});
defineHelper("tplJoin", (list: unknown, sep?: unknown): string => {
  if (!Array.isArray(list)) return "";
  return list.join(typeof sep === "string" ? sep : ",");
}, { args: [z.array(z.string()), z.string()], returns: z.string() });

const FIELDS: Record<string, FieldType> = {
  "input.name": { kind: "str" },
  "input.tags": { kind: "array", items: { kind: "str" } },
  "input.score": { kind: "int" },
  "input.profile": {
    kind: "object",
    nullish: true,
    fields: { city: { kind: "str" }, nick: { kind: "str" } },
  },
};

/*
 * 假 ctx：用生产同一个 `typeAtPathTolerant`（含可空性沿路径传递）。
 * 手写一份简易下钻会漏掉「父对象可空 → 子字段也可空」这条规则，
 * 那恰恰是被测行为。
 */
const ctx = {
  fieldType: (p: string) => {
    if (FIELDS[p]) return FIELDS[p]!;
    const parts = p.split(".");
    for (let i = parts.length - 1; i > 0; i--) {
      const root = FIELDS[parts.slice(0, i).join(".")];
      if (!root) continue;
      return typeAtPathTolerant(root, parts.slice(i).join("."));
    }
    return null;
  },
};

/** 检查一段模板，返回错误消息。 */
function check(body: string, c = ctx): string[] {
  return checkTemplateBody(body, c).map((i) => i.message);
}

/* ══════════════ 可以脱离 flow 单独跑 ══════════════ */

test("模板检查：不依赖 flow 编译即可运行", () => {
  /* 这里没有任何 flow、没有 StoredFlow —— 只有一段模板正文 + 字段表 */
  assert.deepEqual(check("问候 ${input.name}"), []);
});

test("模板检查：块结构配平在解析阶段报", () => {
  const errs = check("${if input.score > 0}没有 endif");
  assert.ok(errs.length > 0, "未闭合的 if 应当报错");
});

/* ══════════════ 插值类型 ══════════════ */

test("模板：未知字段报错", () => {
  const errs = check("${input.nope}");
  assert.ok(errs.length > 0);
  assert.match(errs.join("\n"), /nope|无法解析/);
});

test("模板：数组插值被拒（会渲染成 [object Object]）", () => {
  const errs = check("${input.tags}");
  assert.ok(errs.length > 0);
});

/* ══════════════ 条件 ══════════════ */

test("模板条件：可空字段参与有序比较必须写 !", () => {
  const errs = check("${if input.profile.city > 0}x${endif}");
  assert.ok(errs.length > 0);
  assert.match(errs.join("\n"), /null|可空/);
});

test("模板条件：通用表达式照常可用（算术）", () => {
  assert.deepEqual(check("${if input.score + 1 > 0}x${endif}"), []);
});

test("模板条件：isEmpty 可用", () => {
  assert.deepEqual(check("${if input.tags isEmpty}x${endif}"), []);
});

/* ══════════════ helper 引用（名字 / 参数 / 类型） ══════════════ */

test("模板：未注册的 helper 名字报错", () => {
  const errs = check("${tplUppr(input.name)}");
  assert.ok(errs.length > 0, "拼错的名字必须报");
  assert.match(errs.join("\n"), /未知函数或 helper：tplUppr/);
});

test("模板：已注册的 helper 通过", () => {
  assert.deepEqual(check("${tplUpper(input.name)}"), []);
});

test("模板：helper 实参类型不符报错", () => {
  /* tplJoin 第一个参数要 array<string>，传了 str */
  const errs = check("${tplJoin(input.name)}");
  assert.ok(errs.length > 0);
  assert.match(errs.join("\n"), /参数类型不符|要 array/);
});

test("模板：helper 实参类型相符通过", () => {
  assert.deepEqual(check("${tplJoin(input.tags)}"), []);
});

/* ══════════════ 内建函数不是 helper ══════════════ */

/**
 * `len` / `subsetOf` 是**语言内建**，不在 helper 注册表里。
 * 模板检查必须认识它们，否则每个模板用 len 都会被判「未注册」。
 */
test("模板：内建函数 len 可用", () => {
  assert.deepEqual(check("${len(input.tags)}"), []);
});

test("模板：内建函数参数类型仍然校验", () => {
  const errs = check("${len(input.score)}");
  assert.ok(errs.length > 0, "len(int) 应当报错");
  assert.match(errs.join("\n"), /len 只接受/);
});

/* ══════════════ 只有模板出错时，flow 才不复用它的结果 ══════════════ */

/**
 * 模板检查**不改字段表** —— 它拿到的 `fieldType` 是只读函数。
 * 这里用「检查前后同一张表」间接证明：检查不产生新类型。
 */
test("模板检查：只读字段表，不产生新类型", () => {
  const before = JSON.stringify(FIELDS);
  check("${input.name}${len(input.tags)}${if input.score > 0}x${endif}");
  assert.equal(JSON.stringify(FIELDS), before, "检查不该修改传入的字段表");
});