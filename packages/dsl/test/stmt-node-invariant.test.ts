/**
 * **不变量：语句 ↔ 节点**。
 *
 * ## 为什么这条不变量值得单独测
 *
 * 可视化编辑器是**按 AST 语句**画图的：一条语句 = 一张可编辑的卡片。
 * 如果 lower 让一条语句产出 0 个或 2 个节点，图与源码就对不上了：
 *
 *   - 2 个节点  → 图上多出一张卡片，编辑它改的却是同一条语句（歧义）
 *   - 0 个节点  → 语句在图上消失，用户改不到它
 *
 * 这不是假想问题：`output.x = llm.text(user=llm.text(...))` 曾经能编译，
 * 但只产出 **1 个** llm 节点 —— 内层调用静默丢失。现在 checker 已经禁止
 * 这种写法（`verifyOneWorker`），本测试是**兜底**：即便 checker 有疏漏，
 * lower 层面的对应关系也不许被破坏。
 *
 * ## 精确表述
 *
 * ```text
 * 赋值（assign）       恰好 1 个 worker 节点
 * fail                 恰好 1 个 fail 节点
 * prompt_macro 定义    恰好 0 个节点
 * if                   0 个（条件压到底下那条语句上）
 * ```
 *
 * 外加**整份 flow 至多 1 个** `output` 汇聚节点 —— 它不属于任何一条语句，
 * 是全局的响应出口。所以断言时要把它排除掉，单独检查。
 */
import { test } from "node:test";
import assert from "node:assert/strict";

import { parseFlow } from "../src/parser.ts";
import { checkFlow } from "../src/checker.ts";
import { lowerFlow } from "../src/lower.ts";
import type { FlowContract } from "../../schema/src/field-types.ts";
import type { Stmt } from "../src/ast.ts";

const CONTRACT: FlowContract = {
  input: {
    kind: "object",
    fields: {
      n: { kind: "int" },
      s: { kind: "str" },
      tags: { kind: "array", items: { kind: "str" } },
    },
  },
  output: {
    reply: { kind: "str" },
    ok: { kind: "bool" },
    count: { kind: "int" },
  },
};

/** 编译到 lower，返回节点（不含 output 汇聚节点）与 AST。 */
function lower(src: string) {
  const p = parseFlow(src);
  assert.deepEqual(p.errors.map((e) => e.message), [], `应当能解析：\n${src}`);

  const checked = checkFlow(p.file!, CONTRACT, "input");
  assert.deepEqual(
    checked.errors.map((e) => e.message),
    [],
    `应当通过检查：\n${src}`,
  );

  const l = lowerFlow(p.file!, { name: "t", checked });
  assert.deepEqual(
    l.errors.map((e) => e.message),
    [],
    `应当能 lower：\n${src}`,
  );

  /* output 汇聚节点是全局的，不属于任何语句 —— 单独剔除 */
  const all = l.flow!.nodes;
  const workers = all.filter((n) => n.kind !== "output");
  const outputs = all.filter((n) => n.kind === "output");

  return { file: p.file!, workers, outputs };
}

/** 展平 AST：返回除 if 包裹外的所有「实体语句」。 */
function entities(stmts: readonly Stmt[], out: Stmt[] = []): Stmt[] {
  for (const s of stmts) {
    if (s.kind === "if") entities([s.body], out);
    else out.push(s);
  }
  return out;
}

/* ══════════════ ① 每条赋值 = 恰好 1 个 worker 节点 ══════════════ */

const ASSIGN_CASES: [string, string][] = [
  ["prompt 字面量", `p = prompt \`hi\`;`],
  ["模板引用", `p = prompt \`hi\`;\nq = prompt \`\${p}\`;`],
  ["llm.text", `u = prompt \`hi\`;\noutput.reply = llm.text(profile="main", user=u);`],
  ["纯表达式（内建函数）", `n = len(input.tags);`],
  ["算术", `n = input.n + 1;`],
  ["字面量", `output.reply = "x";`],
  ["字段别名", `output.reply = input.s;`],
  ["写 output 字段", `output.count = len(input.tags);`],
];

for (const [label, src] of ASSIGN_CASES) {
  test(`不变量：赋值「${label}」产出恰好 1 个节点`, () => {
    const { file, workers } = lower(src);
    const assigns = entities(file.stmts).filter((s) => s.kind === "assign");
    assert.ok(assigns.length > 0, "至少有一条赋值");

    assert.equal(
      workers.length,
      assigns.length,
      `赋值 ${assigns.length} 条，worker 节点 ${workers.length} 个（${workers.map((w) => w.kind).join(", ")}）—— 必须一一对应`,
    );
  });
}

/* ══════════════ ② fail = 1 个节点 ══════════════ */

test("不变量：fail 产出恰好 1 个 fail 节点", () => {
  const { workers } = lower(`fail critical "炸了";`);
  assert.equal(workers.length, 1);
  assert.equal(workers[0]!.kind, "fail");
});

/* ══════════════ ③ prompt_macro 定义 = 0 个节点 ══════════════ */

test("不变量：prompt_macro 定义产出 0 个节点", () => {
  const { workers } = lower(`prompt_macro h(x) \`-\${x}\`;\noutput.reply = "y";`);

  /* 只有那条 output 赋值的节点 */
  assert.equal(workers.length, 1, `prompt_macro 不该产出节点，实际 ${workers.length} 个`);
  assert.equal(workers[0]!.kind, "assign");
});

/* ══════════════ ④ if 不产出节点，条件压到底下 ══════════════ */

test("不变量：if 不产出额外节点，条件变成底下语句的 when", () => {
  const plain = lower(`output.reply = "x";`);
  const withIf = lower(`if input.n > 0: output.reply = "x";`);

  assert.equal(
    withIf.workers.length,
    plain.workers.length,
    "加一层 if 不应改变节点数",
  );

  /* 条件必须落在那个节点上，而不是变成额外节点 */
  const w = withIf.workers[0]! as unknown as { when?: unknown };
  assert.deepEqual(
    w.when,
    { field: "input.n", op: "gt", value: 0 },
    "条件应当落在节点上",
  );
});

/* ══════════════ ⑤ 全局至多 1 个 output 汇聚节点 ══════════════ */

test("不变量：output 汇聚节点至多 1 个", () => {
  for (const src of [
    `output.reply = "x";`,
    `output.reply = "x";\noutput.count = 1;\noutput.ok = true;`,
    `n = len(input.tags);\noutput.count = n;`,
  ]) {
    const { outputs } = lower(src);
    assert.ok(outputs.length <= 1, `${src} → ${outputs.length} 个 output 节点`);
  }
});

test("不变量：没有 output.* 赋值时，不产生 output 节点", () => {
  const { outputs } = lower(`prompt_macro h(x) \`-\${x}\`;\nn = len(input.tags);`);
  assert.equal(outputs.length, 0);
});

/* ══════════════ ⑥ 嵌套 if 的 when 合并 ══════════════ */

test("不变量：if 嵌套（程序化构造）仍只产出 1 个节点", () => {
  /* 语法禁止 `if a: if b: stmt`，但等价写法是 && —— 节点数必须相同 */
  const chained = lower(`if input.n > 0 && input.s == "a": output.count = 1;`);
  assert.equal(chained.workers.length, 1);

  const w = chained.workers[0]! as unknown as { when?: unknown };
  assert.deepEqual(
    w.when,
    {
      all: [
        { field: "input.n", op: "gt", value: 0 },
        { field: "input.s", op: "eq", value: "a" },
      ],
    },
    "两个条件应合并成 all(...)",
  );
});