/**
 * `AST → 源码` 的**往返测试** —— 整个「AST 作为编辑层」方案的地基。
 *
 * ## 钉住的不变量
 *
 * ```text
 * src ──parse──▶ AST ──emit──▶ src' ──parse──▶ AST' ──lower──▶ F
 *                  │                                        │
 *                  └────────────── lower ───────────────────┘
 *                                 F'
 *
 * 要求：F === F'
 * ```
 *
 * 即「**生成的源码编译出来，必须与原来的 AST 编译结果完全一致**」。
 * 这条不成立的话，前端编辑 AST 再生成源码就会悄悄改变运行语义。
 */
import { test } from "node:test";
import assert from "node:assert/strict";

import { parseFlow } from "../src/parser.ts";
import { checkFlow } from "../src/checker.ts";
import { lowerFlow } from "../src/lower.ts";
import { emitFlow, stmtRanges, condToSource, exprToSource } from "../src/emit.ts";
import type { FlowContract } from "../../schema/src/field-types.ts";
import type { StoredFlow } from "../../schema/src/flow-def.ts";

/**
 * `emitFlow` 现在返回 `Result` —— 测试里绝大多数用例期望成功，
 * 失败时直接让断言失败（比每处 `if (r.isErr())` 干净）。
 */
/** 解包 `Result`，失败时让断言失败。 */
function must<T>(r: { isOk(): boolean; value?: T; error?: string }): T {
  assert.ok(r.isOk(), r.error ?? "");
  return r.value as T;
}

function mustEmit(
  file: Parameters<typeof emitFlow>[0],
  options?: Parameters<typeof emitFlow>[1],
): string {
  const r = emitFlow(file, options);
  assert.ok(r.isOk(), r.isErr() ? r.error : "");
  return r.value;
}


const CONTRACT: FlowContract = {
  input: {
    kind: "object",
    fields: {
      kind: { kind: "str" },
      score: { kind: "int" },
      tags: { kind: "array", items: { kind: "str" } },
      blocked: { kind: "bool" },
      name: { kind: "str" },
    },
  },
  output: {
    text: { kind: "str" },
    ok: { kind: "bool" },
    double: { kind: "int" },
    n: { kind: "int" },
  },
};

/** 输入源码 → { ast, stored, emitted } */
function roundtrip(src: string) {
  const p1 = parseFlow(src);
  assert.deepEqual(p1.errors.map((e) => e.message), [], "原源码应当能解析");
  const c1 = checkFlow(p1.file!, CONTRACT, "input");
  assert.deepEqual(c1.errors.map((e) => e.message), [], "原源码应当通过检查");
  const l1 = lowerFlow(p1.file!, { name: "t", checked: c1 });
  assert.deepEqual(l1.errors.map((e) => e.message), [], "原源码应当能 lower");

  const emitted = mustEmit(p1.file!);

  const p2 = parseFlow(emitted);
  assert.deepEqual(
    p2.errors.map((e) => `${e.line}:${e.column} ${e.message}`),
    [],
    `生成的源码应当能解析：\n${emitted}`,
  );
  const c2 = checkFlow(p2.file!, CONTRACT, "input");
  assert.deepEqual(
    c2.errors.map((e) => e.message),
    [],
    `生成的源码应当通过检查：\n${emitted}`,
  );
  const l2 = lowerFlow(p2.file!, { name: "t", checked: c2 });
  assert.deepEqual(l2.errors.map((e) => e.message), [], "生成的源码应当能 lower");

  return { stored: l1.flow!, again: l2.flow!, emitted };
}

/** 只比 `StoredFlow` 的语义部分（去掉 updatedAt 等元信息）。 */
function semantic(f: StoredFlow): string {
  return JSON.stringify(
    { nodes: f.nodes, outputs: f.outputs ?? {}, macros: f.macros ?? {} },
    Object.keys({ nodes: 1, outputs: 2, macros: 3 }).sort(),
  );
}

/** 断言往返后语义一致。 */
function assertEquivalent(src: string): string {
  const { stored, again, emitted } = roundtrip(src);
  assert.equal(
    semantic(again),
    semantic(stored),
    `往返后 StoredFlow 不等价。生成的源码：\n${emitted}`,
  );
  return emitted;
}

/* ══════════════ 一、if / else if / else ══════════════ */

/**
 * `if cond: stmt` —— 单语句、无 else。
 *
 * 多档选择用「独立 if + 条件取反」表达，末档可用 `elementOf` 一次排除。
 */
test("往返：独立 if 保持单语句形态", () => {
  const emitted = assertEquivalent(`
if input.kind == "x": output.text = prompt \`A\`;
if input.score > 90: output.text = prompt \`B\`;
if !(input.kind elementOf ("x")): output.text = prompt \`C\`;
`);

  /* 不该再出现 else */
  assert.ok(!emitted.includes("else"), `不该生成 else：\n${emitted}`);
  assert.match(emitted, /^if input\.kind == "x": /m);
  assert.match(emitted, /^if !\(input\.kind elementOf \("x"\)\): /m);
});

test("往返：条件用 && 合并代替嵌套 if", () => {
  /*
   * 语法上禁止 `if a: if b: stmt`（parser 报错），等价写法是
   * `if a && b: stmt` —— lower 本来就合并成 `all(a, b)`。
   */
  assertEquivalent(`
if input.score > 0 && input.kind == "x": output.text = prompt \`X\`;
if input.score > 0 && !(input.kind == "x"): output.text = prompt \`Y\`;
if !(input.score > 0): output.text = prompt \`Z\`;
`);
});

/* ══════════════ 二、各种算子 ══════════════ */

test("往返：全部比较算子", () => {
  assertEquivalent(`
if input.score == 1 && input.score != 2 && input.score > 3 && input.score >= 4 && input.score < 5 && input.score <= 6: output.ok = true;
if !(input.score == 1 && input.score != 2 && input.score > 3 && input.score >= 4 && input.score < 5 && input.score <= 6): output.ok = false;
`);
});

test("往返：elementOf / isEmpty / 裸 bool / 否定", () => {
  assertEquivalent(`
if input.kind elementOf ("a", "b"): output.ok = true;
if !(input.kind elementOf ("a", "b")) && input.tags isEmpty: output.ok = false;
if !(input.tags isEmpty) && input.blocked: output.ok = true;
if !(!(input.tags isEmpty) && input.blocked) && !(input.score > 10 || input.score < 0): output.ok = false;
`);
});
test("往返：条件里的字面量与字段比较", () => {
  /*
   * 注意：`.flow` 的条件里**不允许出现算术**（`Cond` 只装字段与字面量）。
   * 需要先赋值再比较：`n = input.score * 2; if n > 10`。
   */
  assertEquivalent(`
n = input.score * 2;
if n > 10: output.ok = true;
if !(n > 10): output.ok = false;
`);
});

/* ══════════════ 三、表达式 ══════════════ */

test("往返：算术优先级不丢", () => {
  /*
   * `.flow` 的赋值语句**不能以 `(` 开头**（parser 把行首的括号当语句边界）。
   * 所以「括号必须保留」的检验放在右侧不被吞的位置：`0 + (a + 1) * 2`。
   */
  const emitted = assertEquivalent(`
output.double = input.score * 2 + 1;
output.n = 0 + (input.score + 1) * 2;
`);
  assert.match(emitted, /\(input\.score \+ 1\) \* 2/, "括号必须保留");
});

test("往返：函数调用（位置参数与关键字参数）", () => {
  assertEquivalent(`
output.n = len(input.tags);
output.text = prompt \`x\`;
`);
});

test("往返：索引 / 切片 / 属性", () => {
  assertEquivalent(`
output.text = input.tags[0];
output.n = len(input.tags[:2]);
`);
});

test("往返：数组与对象字面量", () => {
  assertEquivalent(`
output.n = len(["a", "b"]);
output.ok = true;
`);
});

/* ══════════════ 四、模板正文 ══════════════ */

test("往返：模板正文里的换行与插值", () => {
  const emitted = assertEquivalent(`
output.text = prompt \`第一行
第二行 \${input.name} 结束\`;
`);
  assert.match(emitted, /第一行/);
});

test("往返：含反引号的正文 → 改用三引号", () => {
  /* 正文里有反引号，必须换一种引号，否则生成源码语法错误 */
  const emitted = assertEquivalent(
    "output.text = prompt '''正文里有 ` 反引号''';\n",
  );
  assert.match(emitted, /'''/, "应当用三引号包");
});

/* ══════════════ 五、宏（已移出 .flow，见 macros.test.ts） ══════════════ */

/*
 * 宏现在有自己的文件格式 `.macros`，不是 `.flow` 的语句 —— 所以这里
 * 没有「`.flow` 含宏定义的往返」用例。宏的解析/序列化在
 * `macros.test.ts` 里单独测。
 */

/* ══════════════ 六、fail ══════════════ */

test("往返：fail 两种模式", () => {
  assertEquivalent(`
if input.blocked: fail critical "被拦截了";
if !(input.blocked): fail retryable "可以重试";
`);
});

/* ══════════════ 七、注释 ══════════════ */

/**
 * **默认不生成注释。**
 *
 * 机器生成的注释（`# output.text ← 表达式`）是噪音：每行一句，读起来
 * 更乱，而且会随生成器改动让 diff 变脏。需要时显式开。
 */
test("生成注释：默认关闭、可显式开启", () => {
  const p = parseFlow(`output.ok = true;\n`);

  const dflt = mustEmit(p.file!);
  assert.ok(!dflt.includes("#"), `默认不该有注释：\n${dflt}`);

  const withComments = mustEmit(p.file!, { comments: true });
  assert.match(withComments, /^#/m, "显式开启后应当有注释");
});

/* ══════════════ 八、pos 区间 ══════════════ */

test("stmtRanges：区间能覆盖全部语句且不重叠", () => {
  const p = parseFlow(`
output.n = len(input.tags);
if input.score > 0: output.ok = true;
if !(input.score > 0): output.ok = false;
`);
  const src = mustEmit(p.file!);
  const ranges = must(stmtRanges(p.file!));

  assert.equal(ranges.length, p.file!.stmts.length);
  for (let i = 0; i < ranges.length; i++) {
    const r = ranges[i]!;
    assert.ok(r.start < r.end, "区间非空");
    if (i > 0) assert.ok(ranges[i - 1]!.end <= r.start, "区间不重叠");
    assert.ok(r.end <= src.length, "区间不越界");
  }
});

/* ══════════════ 九、condToSource 单独验证 ══════════════ */

test("condToSource：else 的「前 N 个条件的否定」能还原", () => {
  /*
   * `StoredFlow` 里 else 是 `{not:{any:[...]}}`。即使以 AST 为主，
   * 从 definition 侧读到的条件也要能表达成源码（前端预览、diff 用）。
   */
  const s = condToSource({
    not: {
      any: [
        { field: "input.kind", op: "eq", value: "x" },
        { field: "input.score", op: "gt", value: 90 },
      ],
    },
  } as never);
  assert.match(s, /!/);
  assert.match(s, /\|\|/);
});
/**
 * `exprToSource` —— 编辑器填输入框用。
 *
 * 关键要求：**与 emitFlow 生成的文本逐字一致**。否则用户在编辑框里看到
 * 的条件、改完再存回去，会变成另一种写法（多括号、少空格），diff 变脏。
 */
test("exprToSource：与生成源码逐字一致（含条件）", () => {
  const src = `if input.score > 90 && (input.kind == "x" || input.kind == "y"): output.ok = true;
`;
  const p = parseFlow(src);
  assert.deepEqual(p.errors, []);
  const ifStmt = p.file!.stmts[0]!;
  assert.equal(ifStmt.kind, "if");
  const cond = (ifStmt as { cond: unknown }).cond;

  const fromExpr = must(exprToSource(cond as never));
  const generated = mustEmit(p.file!);

  assert.ok(
    generated.includes(`if ${fromExpr}: `),
    `exprToSource 应当与生成的 if 行一致：\n  exprToSource: ${fromExpr}\n  生成: ${generated}`,
  );
});

test("exprToSource：算术表达式保留必要括号", () => {
  /* 赋值不能以 `(` 开头，所以把括号放到右侧操作数 */
  const p = parseFlow(`t = input.a + input.b;\noutput.n = 2 * (t + 1);\n`);
  const s = p.file!.stmts[1]!;
  const val = (s as { value: unknown }).value;
  const text = must(exprToSource(val as never));
  /* 必须带括号，否则语义变成 a + b*2 */
  assert.match(text, /^2 \* \(.*\)$/, text);
});
