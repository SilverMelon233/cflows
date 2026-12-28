/**
 * editor 包的测试（此前为 0 测试）。
 *
 * 覆盖框架无关的图构造：节点/边映射、依赖去重、布局。
 */
import { test } from "node:test";
import assert from "node:assert/strict";

import { buildAstFlow, type AstGraphDTO } from "../src/ast-graph.ts";

const G: AstGraphDTO = {
  nodes: [
    { id: "0", kind: "prompt", label: "p", detail: "", cond: null, editable: ["setTarget"] },
    { id: "1", kind: "call", label: "llm", detail: "", cond: 'input.a == "x"', editable: ["setLlm"] },
  ],
  conds: [{ stmtId: "1", cond: 'input.a == "x"' }],
  deps: [{ from: "0", to: "1", fields: ["prompt.p"] }],
};

test("buildAstFlow：节点与边映射", () => {
  const { nodes, edges } = buildAstFlow(G);
  assert.equal(nodes.length, 2);
  assert.equal(nodes[0]!.id, "0");
  assert.equal((nodes[0]!.data as { kind: string }).kind, "prompt");
  assert.equal((nodes[1]!.data as { cond: string }).cond, 'input.a == "x"');
  assert.equal(edges.length, 1);
  assert.equal(edges[0]!.source, "0");
  assert.equal(edges[0]!.target, "1");
});

test("buildAstFlow：重复依赖只画一条边", () => {
  const { edges } = buildAstFlow({
    ...G,
    deps: [
      { from: "0", to: "1", fields: ["a"] },
      { from: "0", to: "1", fields: ["b"] },
    ],
  });
  assert.equal(edges.length, 1);
});

test("buildAstFlow：onEdit 注入到 data", () => {
  let hit = "";
  const { nodes } = buildAstFlow(G, (id) => (hit = id));
  const cb = (nodes[0]!.data as { onedit?: () => void }).onedit;
  assert.equal(typeof cb, "function");
  cb?.();
  assert.equal(hit, "0");
});

test("buildAstFlow：空图不炸", () => {
  const { nodes, edges } = buildAstFlow({ nodes: [], conds: [] });
  assert.equal(nodes.length, 0);
  assert.equal(edges.length, 0);
});
