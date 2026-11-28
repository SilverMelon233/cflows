/**
 * **绝不允许跳过语义检查** —— 这是硬要求，不是优化项。
 *
 * ## 背景
 *
 * 早先模板的 `${if ...}` 是这么检查的：
 *
 *     Expr ──condAstToStaticCond──▶ Cond ──checkCond──▶ 问题
 *                ↑ 转换失败 → return []
 *
 * `Cond` 只能装「字段 + 算子 + 字面量」。凡是装不下的条件
 * （`len(x) > 0`、`a + b > 5`、`fmt(t) == "x"`）**整条检查被跳过** ——
 * 有序比较只认数值、可空守卫、enum 取值域，一条都不查。
 *
 * 现在 `cond-semantics.ts` 直接对 `Expr` 检查，**没有任何跳过分支**。
 * 这个文件锁定每一条规则，防止有人以后再引入「转不过去就跳过」。
 */
import { test } from "node:test";
import assert from "node:assert/strict";

import { checkTemplateBody } from "../src/template-check.ts";
import { parseExprCode } from "../src/parser.ts";
import { checkCondExpr } from "../src/cond-semantics.ts";
import { typeOfAst } from "../src/expr-type.ts";
import { typeAtPathTolerant } from "../../schema/src/field-path.ts";
import type { FieldType } from "../../schema/src/field-types.ts";

/* ══════════════ 测试用字段表（含下钻） ══════════════ */

const FIELDS: Record<string, FieldType> = {
  "input.n": { kind: "int" },
  "input.s": { kind: "str" },
  "input.b": { kind: "bool" },
  "input.tags": { kind: "array", items: { kind: "str" } },
  "input.objs": { kind: "array", items: { kind: "object", fields: { x: { kind: "str" } } } },
  "input.p": { kind: "object", nullish: true, fields: { c: { kind: "str" }, k: { kind: "int" } } },
};

/** 与生产一致的查表：最长前缀 + 下钻（含可空性沿路径传递）。 */
const fieldType = (p: string): FieldType | null => {
  if (FIELDS[p]) return FIELDS[p]!;
  const parts = p.split(".");
  for (let i = parts.length - 1; i > 0; i--) {
    const root = FIELDS[parts.slice(0, i).join(".")];
    if (root) return typeAtPathTolerant(root, parts.slice(i).join("."));
  }
  return null;
};

/** 模板条件的错误消息。 */
const tplCond = (cond: string): string[] =>
  checkTemplateBody(`\${if ${cond}}x\${endif}`, { fieldType }).map((i) => i.message);

/** 表达式（值位置）的错误消息。 */
const tplExpr = (expr: string): string[] =>
  checkTemplateBody(`\${${expr}}`, { fieldType }).map((i) => i.message);

/* ══════════════ 一、以前会被「转换失败」跳过的形态 ══════════════ */

/**
 * 这些条件都含函数调用 / 算术，**过去 `condAstToStaticCond` 返回 null**，
 * 于是整条语义检查被跳过。现在必须逐条报出来。
 */

test("不跳过：含函数调用的比较，算子类型仍要查", () => {
  const e = tplCond("len(input.tags) > 0 && input.tags > 0");
  assert.ok(e.length > 0, "`input.tags > 0` 是有序比较用错类型，必须报");
  assert.match(e.join("\n"), /有序比较只能用于数值/);
});

test("不跳过：算术比较里的类型错误要报", () => {
  const e = tplCond("input.n + input.s > 0");
  assert.ok(e.length > 0, "int + str 是算术类型错，必须报");
});

test("不跳过：可空字段在含调用的复合条件里仍要守卫", () => {
  const e = tplCond("len(input.s) > 0 && input.p.c > 0");
  assert.ok(e.length > 0);
  assert.match(e.join("\n"), /可空字段参与比较但未排除 null/);
});

test("不跳过：插值里的算术类型错要报", () => {
  const e = tplExpr("input.n + input.s");
  assert.ok(e.length > 0, "插值也要查类型，不能只查「推不推得出」");
});

/* ══════════════ 二、每条语义规则都要生效 ══════════════ */

test("规则：有序比较只认数值", () => {
  assert.match(tplCond("input.tags > 0").join("\n"), /有序比较只能用于数值/);
  assert.match(tplCond("input.s > 0").join("\n"), /有序比较只能用于数值/);
  /* int / float 合法 */
  assert.deepEqual(tplCond("input.n > 0"), []);
});

test("规则：相等比较只认标量", () => {
  assert.match(tplCond("input.tags == input.tags").join("\n"), /相等比较只支持标量/);
  assert.match(tplCond("input.p == input.p").join("\n"), /相等比较只支持标量/);
});

/**
 * 回归：与 `null` 比较是**合法**的判空写法，不受「只认标量」限制。
 *
 * `course != null` 问的是「有没有值」，与 course 是对象还是数组无关。
 * 早先漏了这个例外，把生产 flow 里大量 `x != null` 误报成
 * 「相等比较只支持标量」（实测 reply_planned.flow 报 3 处）。
 */
test("规则：与 null 比较对任意类型都合法", () => {
  assert.deepEqual(tplCond("input.tags != null"), [], "数组判空");
  assert.deepEqual(tplCond("input.tags == null"), [], "数组判 null");
  assert.deepEqual(tplCond("input.p != null"), [], "对象判空");
  assert.deepEqual(tplCond("input.p == null"), [], "对象判 null");
  assert.deepEqual(tplCond("input.n != null"), [], "标量判空也合法");
});

test("规则：可空字段必须写 `!`", () => {
  assert.match(tplCond("input.p.c > 0").join("\n"), /可空字段参与比较但未排除 null/);
  assert.match(tplCond("input.p.k > 0").join("\n"), /可空字段参与比较但未排除 null/);
  /* 写了 `!` 就不再报可空守卫 */
  assert.ok(
    !tplCond("input.p.k! > 0").join("\n").includes("未排除 null"),
    "写了 ! 不该再报可空守卫",
  );
});

test("规则：isEmpty 只接受 array / str", () => {
  assert.match(tplCond("input.n isEmpty").join("\n"), /isEmpty 只接受 array \/ str/);
  assert.deepEqual(tplCond("input.tags isEmpty"), []);
  assert.deepEqual(tplCond("input.s isEmpty"), []);
});

test("规则：elementOf 右侧必须是数组", () => {
  assert.match(tplCond("input.s elementOf input.n").join("\n"), /必须是数组/);
});

test("规则：elementOf 元素必须是标量", () => {
  assert.match(tplCond('"a" elementOf input.objs').join("\n"), /只支持标量元素/);
  /* 标量元素合法 */
  assert.deepEqual(tplCond('"a" elementOf input.tags'), []);
});

test("规则：比较两侧类型必须兼容", () => {
  assert.match(tplCond("input.n == input.s").join("\n"), /比较两侧类型不一致/);
});

test("规则：条件整体必须是 bool", () => {
  assert.match(tplCond("input.n").join("\n"), /必须是 bool/);
  assert.deepEqual(tplCond("input.b"), [], "裸 bool 字段是合法的");
});

/* ══════════════ 三、合法写法不受影响 ══════════════ */

test("合法：通用表达式都能写", () => {
  for (const c of [
    "input.n > 0",
    "len(input.tags) > 0",
    "input.n + 1 > 0",
    "input.tags isEmpty",
    "!input.tags isEmpty",
    "input.n > 0 && input.s != null",
    "input.b",
    "input.s elementOf input.tags",
    '"a" elementOf input.tags',
  ]) {
    assert.deepEqual(tplCond(c), [], `${c} 应当合法`);
  }
});

/* ══════════════ 四、flow 与模板走同一份规则 ══════════════ */

/**
 * `checkCondExpr` 是**唯一**入口：flow 的 `if` 与模板的 `${if}` 都调它。
 * 这里直接对它做断言，证明规则本身与「在哪个位置」无关。
 */
test("共用：checkCondExpr 对同一条件给同样结论", () => {
  const typeOf = (e: Parameters<typeof typeOfAst>[0]): FieldType | null =>
    typeOfAst(e, fieldType, () => null, {}, new Map());

  const parse = (code: string) => parseExprCode(code).expr!;

  /* 同一个条件，两种入口（模板 / 直接调）结论一致 */
  assert.ok(checkCondExpr(parse("input.tags > 0"), { typeOf }).length > 0);
  assert.ok(tplCond("input.tags > 0").length > 0);

  assert.deepEqual(checkCondExpr(parse("input.n > 0"), { typeOf }), []);
  assert.deepEqual(tplCond("input.n > 0"), []);
});

/**
 * 回归：`typeOf` 推不出类型时**不误报**，但也不会因此漏掉能判的规则。
 *
 * 「推不出类型」与「语义非法」是两件事：
 *
 *   推不出   → 这一项交给类型检查报，语义模块不凭空报错
 *   推得出   → 语义规则必须执行
 *
 * 关键是不能用「整个条件推不出类型」当作**跳过全部规则**的理由。
 */
test("不跳过：类型缺失时不误报，也不跳过能判的规则", () => {
  const parse = (code: string) => parseExprCode(code).expr!;

  /* 全部类型都推不出 —— 语义规则拿不到类型，不该凭空报错 */
  assert.deepEqual(checkCondExpr(parse("unknown.x > 0"), { typeOf: () => null }), []);

  /* 部分推得出：只有推得出的那一侧被检查 */
  const partial = checkCondExpr(parse("input.tags > unknown.y"), {
    typeOf: (e) => (e.kind === "field" && e.path === "input.tags" ? { kind: "array", items: { kind: "str" } } : null),
  });
  assert.ok(partial.length > 0, "左侧类型推得出，就该报「有序比较只能用于数值」");
  assert.match(partial.map((i) => i.message).join("\n"), /有序比较只能用于数值/);
});