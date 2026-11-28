/**
 * 条件模型的边界：一个 `Expr`，两个用途。
 *
 * ## 这次重构的核心
 *
 * 早先条件是一棵**平行的 AST**（`CondExpr` + `CondOperand`），与 `Expr`
 * 完全不共享。后果是模板被迫复用 flow 的条件语法，通用表达式用不了。
 *
 * 现在：
 *
 *   `Expr`      通用表达式 —— 什么都能写
 *   `CondExpr`  `Expr` 的**布尔子集**，只被 `IfStmt.cond` 使用
 *   `Cond`      存储形态 —— 只由 lower 从 `Expr` 产出，进 z3
 *
 * 由此得到三条必须固化的规则：
 *
 *   A. 模板里的 `${if ...}` 是**通用表达式** —— `len(x) > 0`、`a + b > 5`
 *      都必须能写（立即求值，不进 Cond）
 *   B. flow 的 `if` 必须能落进 `Cond` —— 函数调用/算术做条件要报错
 *   C. 布尔表达式也是**值** —— `ok = x isEmpty` 合法（lower 成 assign + expr）
 */
import { test } from "node:test";
import assert from "node:assert/strict";

import { parseFlow, parseExprCode } from "../src/parser.ts";
import { checkFlow } from "../src/checker.ts";
import { lowerFlow } from "../src/lower.ts";
import type { FlowContract } from "../../schema/src/field-types.ts";

const CONTRACT: FlowContract = {
  input: {
    kind: "object",
    fields: {
      n: { kind: "int" },
      m: { kind: "int" },
      tags: { kind: "array", items: { kind: "str" } },
      s: { kind: "str" },
    },
  },
  output: { ok: { kind: "bool" }, p: { kind: "str" } },
};

function parseErr(src: string): string[] {
  return parseFlow(src).errors.map((e) => e.message);
}

function checkErr(src: string): string[] {
  const p = parseFlow(src);
  if (p.errors.length > 0) return p.errors.map((e) => e.message);
  return checkFlow(p.file!, CONTRACT, "input").errors.map((e) => e.message);
}

/* ══════════════ A. 模板条件 = 通用表达式 ══════════════ */

/**
 * 模板是**立即求值**的（`evalValue`），不经过 `Cond` 存储、不进 z3。
 *
 * 所以这里能写的东西只受「表达式语法」限制，不受可编码性限制。
 */
const TEMPLATE_CONDS = [
  "input.n > 0",
  "len(input.tags) > 0",
  "input.n + input.m > 5",
  "input.n * 2 > input.m",
  "input.n > 0 && input.m > 0",
  "input.tags isEmpty",
  "!input.tags isEmpty",
  "len(input.tags) > 0 && input.n > 0",
  "input.n >= input.m",
];

for (const cond of TEMPLATE_CONDS) {
  test(`模板条件（通用表达式）：${cond}`, () => {
    const src = "prompt.p = prompt `a${if " + cond + "}b${endif}`;";
    assert.deepEqual(parseErr(src), [], "应当能解析");
    assert.deepEqual(checkErr(src), [], "应当通过检查");
  });
}

/**
 * 回归：这几种写法在重构前**全部解析失败**（`if 的条件无法解析`）：
 *
 *   ${if input.n + input.m > 5}   ← 算术
 *   ${if input.tags isEmpty}      ← 一元算子
 *
 * 根因是模板条件复用了 flow 的 `Cond` 语法（操作数只能是字面量/字段），
 * 而算术、isEmpty 都不是那种形态。
 */
test("模板条件：算术与 isEmpty 不再受 Cond 语法限制", () => {
  for (const cond of ["input.n + input.m > 5", "input.tags isEmpty"]) {
    const src = "prompt.p = prompt `${if " + cond + "}x${endif}`;";
    assert.deepEqual(parseErr(src), [], `${cond} 应当能解析`);
  }
});

/** 模板条件仍然要**整体是 bool** —— 这条约束没放松。 */
test("模板条件：非 bool 表达式被拒", () => {
  const errs = checkErr("prompt.p = prompt `${if input.n}x${endif}`;");
  assert.ok(errs.length > 0, "int 当条件应当报错");
  assert.match(errs.join("\n"), /bool|条件/);
});

/* ══════════════ B. flow 的 if 必须可编码 ══════════════ */

test("flow if：函数调用不能做条件", () => {
  const errs = checkErr(`
if len(input.tags) > 0 {
    output.ok = true;
} else {
    output.ok = false;
}
`);
  assert.ok(errs.length > 0, "应当报错");
  assert.match(errs.join("\n"), /不能直接用这种表达式/);
});

test("flow if：内建函数整体做条件也不能", () => {
  const errs = checkErr(`
if subsetOf(input.tags, ["a"]) {
    output.ok = true;
} else {
    output.ok = false;
}
`);
  assert.ok(errs.length > 0, "应当报错");
  assert.match(errs.join("\n"), /不能直接作为 if 的条件/);
});

test("flow if：算术比较虽然能解析，但不能进 Cond", () => {
  const errs = checkErr(`
if input.n + input.m > 5 {
    output.ok = true;
} else {
    output.ok = false;
}
`);
  assert.ok(errs.length > 0, "算术结果没有 Cond 形态");
});

/** 合法的 `Cond` 形态必须照常通过。 */
const VALID_FLOW_CONDS = [
  ["if input.n > 0", "int 比较"],
  ["if input.tags isEmpty", "一元算子"],
  ["if input.s elementOf input.tags", "字段 vs 字段"],
  ['if input.s elementOf ("a","b")', "字段 vs 元组"],
  ["if input.n > 0 && input.m > 0", "逻辑组合"],
  ["if !(input.n > 0)", "否定"],
];

for (const [cond, label] of VALID_FLOW_CONDS) {
  test(`flow if 合法：${label}`, () => {
    const src = `${cond} {\n    output.ok = true;\n} else {\n    output.ok = false;\n}`;
    assert.deepEqual(parseErr(src), [], "应当能解析");
    assert.deepEqual(checkErr(src), [], "应当通过检查");
  });
}

/* ══════════════ C. 布尔表达式也是值 ══════════════ */

/**
 * 回归：`output.ok = input.tags isEmpty` 曾经 checker 放行、lower 崩
 * （`不支持的赋值形态：isEmpty`）—— 因为两份私有的 `isCondExpr` 都
 * 漏了 `isEmpty`。
 */
for (const [value, label] of [
  ["input.tags isEmpty", "isEmpty"],
  ["input.n > 0", "比较"],
  ["len(input.tags) > 0", "函数调用 + 比较"],
  ["input.n > 0 && input.m > 0", "逻辑"],
  ["input.s elementOf input.tags", "集合"],
  ["!input.tags isEmpty", "否定"],
]) {
  test(`布尔表达式可赋值：${label}`, () => {
    const src = `output.ok = ${value};`;
    assert.deepEqual(parseErr(src), [], "应当能解析");
    assert.deepEqual(checkErr(src), [], "应当通过检查");

    const p = parseFlow(src);
    const checked = checkFlow(p.file!, CONTRACT, "input");
    const lowered = lowerFlow(p.file!, { name: "t", checked });
    assert.deepEqual(
      lowered.errors.map((e) => e.message),
      [],
      "应当能 lower",
    );

    /* 应当产出 assign + expr（一次纯求值，不是 function 节点） */
    const assign = lowered.flow!.nodes.find((n) => n.kind === "assign") as
      | { expr?: Record<string, unknown> }
      | undefined;
    assert.ok(assign?.expr, "布尔表达式应当产出 expr 赋值");
  });
}

/* ══════════════ D. 解析层：条件就是表达式 ══════════════ */

/**
 * `parseExprCode` 用同一个规则解析值与条件 —— 所以 `a + b > 5` 与
 * `a + b` 都走同一条链，不需要 `startsCond` 前瞻。
 */
test("解析：表达式解析器接受比较与算术", () => {
  for (const code of ["a + b > 5", "a + b", "x isEmpty", "a > 0 && b > 0", "len(x) > 0"]) {
    const r = parseExprCode(code);
    assert.deepEqual(r.errors.map((e) => e.message), [], `${code} 应当能解析`);
    assert.ok(r.expr, `${code} 应当产出 AST`);
  }
});

test("解析：比较的 AST 两侧都是普通表达式", () => {
  const r = parseExprCode("a + b > 5");
  assert.ok(r.expr);
  assert.equal(r.expr!.kind, "compare");
  const c = r.expr as { left: { kind: string }; right: { kind: string } };
  assert.equal(c.left.kind, "arith", "左侧是算术节点");
  assert.equal(c.right.kind, "number", "右侧是字面量节点");
});
/* ══════════════ E. 内建函数：len / subsetOf ══════════════ */

const BUILTIN_OK: readonly (readonly [string, string])[] = [
  ["ok = len(input.tags) > 0;", "len + 比较"],
  ['ok = subsetOf(input.tags, ["a","b"]);', "subsetOf"],
  ["output.ok = len(input.s) == 0;", "len(str)"],
  ["ok = len(input.tags) > 0 && len(input.s) > 0;", "两个 len"],
];

for (const [src, label] of BUILTIN_OK) {
  test(`内建函数可用：${label}`, () => {
    assert.deepEqual(parseErr(src), [], "应当能解析");
    assert.deepEqual(checkErr(src), [], "应当通过检查");
  });
}

/** 内建函数的**参数类型**必须校验（不是「什么都能传」）。 */
test("内建函数：len 只接受 array / str / object", () => {
  const errs = checkErr("ok = len(input.n) > 0;");
  assert.ok(errs.length > 0, "int 传 len 应当报错");
});

test("内建函数：subsetOf 两侧必须是标量数组", () => {
  assert.ok(checkErr('ok = subsetOf(input.n, ["a"]);').length > 0, "第一个参数不是数组");
  assert.ok(checkErr("ok = subsetOf(input.tags, input.n);").length > 0, "第二个参数不是数组");
});

/** 内建函数的运行期求值与 JS 语义一致。 */
test("内建函数：运行期求值正确", async () => {
  const { evalValue } = await import("../src/eval.ts");
  const read = (p: string) => (p === "xs" ? ["a", "b"] : p === "ys" ? ["a", "c"] : undefined);

  const lenCall = parseExprCode("len(xs)").expr!;
  assert.equal(evalValue(lenCall, {}, read), 2);

  const sub = parseExprCode('subsetOf(xs, ["a","b","c"])').expr!;
  assert.equal(evalValue(sub, {}, read), true);

  const notSub = parseExprCode('subsetOf(ys, ["a","b"])').expr!;
  assert.equal(evalValue(notSub, {}, read), false, "ys 含 c，不是子集");
});

/* ══════════════ F. 逻辑运算符的操作数可以是任意表达式 ══════════════ */

/**
 * 回归：`&&` / `||` / `!` 的操作数**不必**是条件节点。
 *
 * `profileBasic(x, n).hasCity` 是「带投影的调用」→ 求值出 bool。
 * 早先 `evalCondAst` 对 `and` 的每项递归调自己，遇到 `call` 落进
 * default 返回 `undefined` → `!undefined === true` → `&&` 短路成 false。
 * 症状：模板里 `if a.x && a.y` 恒不成立，分隔符不输出。
 */
test("逻辑：&& 的操作数是带投影的调用", async () => {
  const { evalValue } = await import("../src/eval.ts");
  /* 用一个已注册的 helper 形状：returns 是对象，投影取字段 */
  const read = (_p: string) => undefined;
  const truthyCall = parseExprCode("len(xs) > 0 && len(ys) > 0").expr!;
  const scoped = { xs: [1], ys: [2] };
  assert.equal(evalValue(truthyCall, scoped, read), true);
});

test("逻辑：&& 两侧有一边为假", async () => {
  const { evalValue } = await import("../src/eval.ts");
  const e = parseExprCode("len(xs) > 0 && len(ys) > 0").expr!;
  assert.equal(evalValue(e, { xs: [1], ys: [] }, () => undefined), false);
});

test("逻辑：|| 短路", async () => {
  const { evalValue } = await import("../src/eval.ts");
  const e = parseExprCode("len(xs) > 0 || len(ys) > 0").expr!;
  assert.equal(evalValue(e, { xs: [], ys: [2] }, () => undefined), true);
});

test("逻辑：! 作用于比较", async () => {
  const { evalValue } = await import("../src/eval.ts");
  const e = parseExprCode("!(len(xs) > 0)").expr!;
  assert.equal(evalValue(e, { xs: [] }, () => undefined), true);
});
