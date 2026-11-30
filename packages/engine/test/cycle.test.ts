/**
 * **依赖成环必须在 `compileFlow` 里拦住** —— 这是引擎的职责。
 *
 * ## 为什么放在 cflows 而不是宿主
 *
 * 环检测是「这份图能不能跑」的判定，不是某个业务场景的判断。放在引擎里，
 * 所有使用方（本仓库、未来的其他宿主、命令行、测试）自动获得同一套
 * 保护；放在宿主里，每个宿主都得自己写一遍，且迟早与引擎行为不一致。
 *
 * ## 曾经漏掉的两种情况
 *
 * ① **自环**：`buildDeps` 里写了 `if (p.id !== node.id)` —— **主动排除
 *    自己**。于是 `x = f(x)`（等自己先算完再算自己）不进依赖图，
 *    保存、发布全部通过，运行期才报「节点 llmX 缺字段 x」。
 *    那条错误信息是致命误导：用户会去查字段有没有传进来。
 *
 * ② **宿主不调用 compileFlow**：宿主保存草稿时只跑 parse → check →
 *    lower，环检测在 `compileFlow` 里，而它只在 `runDeclaredFlow` 时跑。
 *    所以坏 flow 能被保存、发布，直到第一次请求才炸。
 *    （②的修法在宿主侧，但前提是①先在本函数里成立。）
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { z } from "zod";

import { compileFlow, describeCompileError } from "../src/compile.ts";
import type { NodeDef } from "../src/nodes.ts";

/** 造一个「读 in、写 out」的节点。 */
function node(id: string, reads: string, writes: string): NodeDef<unknown> {
  return {
    id,
    inputs: { [reads]: z.string() },
    outputs: { [writes]: z.string() },
    run: async () => ({ isOk: () => true, isErr: () => false, value: {} }) as never,
  };
}

function compile(nodes: NodeDef<unknown>[], seeds: Record<string, z.ZodType> = {}) {
  return compileFlow({
    id: "t",
    seeds,
    nodes,
    exposes: [],
    requiredOutputs: [],
  });
}

/* ══════════════ ① 自环 ══════════════ */

test("自环：节点读自己写的字段 → 报 self-cycle", () => {
  /* x = f(x)：输入和输出都是 x */
  const r = compile([node("n1", "x", "x")]);
  assert.ok(r.isErr(), "自环必须拒绝");
  const issue = r.error.issues.find((i) => i.kind === "self-cycle");
  assert.ok(issue, `应当有 self-cycle，实际：${JSON.stringify(r.error.issues)}`);
  assert.equal(issue.node, "n1");
  assert.equal(issue.field, "x");
});

test("自环：报错文案要说明「等自己」并给出修复方向", () => {
  const r = compile([node("n1", "x", "x")]);
  assert.ok(r.isErr());
  const msg = describeCompileError(r.error);
  assert.match(msg, /引用了它自己产出的字段/);
  assert.match(msg, /永远启动不了/);
  /* 必须给出可操作的建议，否则用户只会删代码 */
  assert.match(msg, /换成别的字段|先赋值到/);
});

test("自环：不应被误报成普通 cycle（两者修复方式不同）", () => {
  const r = compile([node("n1", "x", "x")]);
  assert.ok(r.isErr());
  assert.equal(r.error.issues.some((i) => i.kind === "cycle"), false, "自环不应当成多节点环");
});

/* ══════════════ ② 多节点环 ══════════════ */

test("环：两节点互相依赖", () => {
  const r = compile([node("a", "y", "x"), node("b", "x", "y")]);
  assert.ok(r.isErr());
  const issue = r.error.issues.find((i) => i.kind === "cycle");
  assert.ok(issue, `应当有 cycle，实际：${JSON.stringify(r.error.issues)}`);
  assert.ok(issue.path.length >= 2);
  /* 路径首尾相同（闭环） */
  assert.equal(issue.path[0], issue.path[issue.path.length - 1]);
});

test("环：三节点环路", () => {
  const r = compile([node("a", "z", "x"), node("b", "x", "y"), node("c", "y", "z")]);
  assert.ok(r.isErr());
  assert.ok(r.error.issues.some((i) => i.kind === "cycle"));
});

/* ══════════════ ③ 正常 DAG 不能误伤 ══════════════ */

test("无环：线性链通过", () => {
  const r = compile([node("a", "seed", "x"), node("b", "x", "y")], {
    seed: z.string(),
  });
  assert.ok(r.isOk(), r.isErr() ? describeCompileError(r.error) : "");
});

test("无环：菱形（一个产出被两处读）通过", () => {
  const r = compile(
    [node("a", "seed", "x"), node("b", "x", "y"), node("c", "x", "z")],
    { seed: z.string() },
  );
  assert.ok(r.isOk(), r.isErr() ? describeCompileError(r.error) : "");
});