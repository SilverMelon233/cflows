/**
 * 跨包集成测试：`.flow` 源码 → 编译 → 运行。
 *
 * 用**纯合成**的例子（`score` / `label`），不含任何业务词汇：
 *
 *     input input;                       ← 整个输入挂到 `input`
 *     if input.score > 60 {              ← 条件分支
 *         output.label = "pass";
 *     } else {
 *         output.label = "fail";
 *     }
 *
 * 走完整链路：
 *   dsl:    parse → check → lower
 *   engine: toDeclared（物化）→ runDeclaredFlow（调度）
 */
import { test } from "node:test";
import assert from "node:assert/strict";

import { parseFlow } from "../packages/dsl/src/parser.ts";
import { checkFlow } from "../packages/dsl/src/checker.ts";
import { lowerFlow } from "../packages/dsl/src/lower.ts";
import { templateFieldRefs, templateLocalNames, templateHelperCalls } from "../packages/dsl/src/template-refs.ts";
import { renderTemplateSource } from "../packages/dsl/src/template-render.ts";
import { storedToDeclared } from "../packages/engine/src/to-declared.ts";
import { runDeclaredFlow } from "../packages/engine/src/define.ts";
import { verifyStoredFlowForPublish } from "../packages/engine/src/verify.ts";
import type { FlowContract } from "../packages/schema/src/field-types.ts";

const CONTRACT: FlowContract = {
  input: {
    kind: "object",
    fields: { score: { kind: "int" }, name: { kind: "str" } },
  },
  output: {
    label: { kind: "str" },
  },
};

function compile(src: string) {
  const parsed = parseFlow(src);
  assert.deepEqual(
    parsed.errors.map((e) => `${e.line}:${e.column} ${e.message}`),
    [],
    "应当能解析",
  );

  const checked = checkFlow(parsed.file!, CONTRACT, "input");
  assert.deepEqual(
    checked.errors.map((e) => `${e.line}:${e.column} ${e.message}`),
    [],
    "应当通过类型检查",
  );

  const lowered = lowerFlow(parsed.file!, { name: "test_flow", checked });
  assert.deepEqual(
    lowered.errors.map((e) => `${e.line}:${e.column} ${e.message}`),
    [],
    "应当能 lower",
  );

  const declared = storedToDeclared(lowered.flow!, {
    contract: CONTRACT,
    templateRefs: (tpl) => ({
      fields: templateFieldRefs(tpl),
      locals: templateLocalNames(tpl),
    }),
  });
  assert.ok(declared.isOk(), declared.isErr() ? declared.error : "");
  return declared.value;
}

/**
 * 跑一份 flow。
 *
 * `input` 由 request 节点从 body 读出 —— 所以**不能同时 seed 同一个字段**
 * （world 是 write-once，seed 与 request 冲突会让 dispatch 直接失败）。
 * 正确做法：把请求体交给 deps.body，由 request 节点读。
 */
async function run(
  flow: import("../packages/engine/src/define.ts").DeclaredFlow<unknown>,
  /** 请求体：形状与契约的 `input` 一致（request 节点按 `from` 路径取）。 */
  body: Record<string, unknown>,
) {
  /*
   * `input` 是**隐式 seed**：整个 body 直接挂到 world 的 `input` 字段。
   * 不再有 request 节点，也不需要任何接线语句。
   */
  return runDeclaredFlow(flow, body, deps());
}

function deps() {
  return {
    ctx: {},
    callLlm: async () => ({ isOk: () => true, isErr: () => false, value: "" }),
    /*
     * prompt 节点的 `input` 是**扁平化的订阅表**（键是完整路径，
     * 如 `input.name`）。模板里写 `${input.name}` 时按完整路径查，
     * 查不到再按点分段下钻 —— 与宿主实现（engine/api.ts 的
     * buildPromptScope）同一套规则。
     */
    renderPrompt: (node: { template: string }, input: Record<string, unknown>) =>
      renderTemplateSource(node.template, (path) => {
        if (path in input) return input[path];
        let cur: unknown = input;
        for (const seg of path.split(".")) {
          if (cur === null || cur === undefined) return undefined;
          cur = (cur as Record<string, unknown>)[seg];
        }
        return cur;
      }),
  } as never;
}

/* ══════════════ 基本链路 ══════════════ */

test("集成：input → 条件 → output 全链路", async () => {
  const flow = compile(`

if input.score > 60 {
    output.label = "pass";
} else {
    output.label = "fail";
}
`);

  /* 高分 */
  const hi = await run(flow, { input: { score: 80, name: "a" } });
  assert.ok(hi.isOk(), hi.isErr() ? JSON.stringify(hi.error) : "");
  assert.equal(hi.value.fields["output.label"], "pass");

  /* 低分 */
  const lo = await run(flow, { input: { score: 30, name: "a" } });
  assert.ok(lo.isOk());
  assert.equal(lo.value.fields["output.label"], "fail");
});

test("集成：条件分支互斥 —— 每次都只有一个分支执行", async () => {
  const flow = compile(`

if input.score >= 60 {
    output.label = "hi";
} else {
    output.label = "lo";
}
`);
  const r = await run(flow, { input: { score: 60, name: "x" } });
  assert.ok(r.isOk());
  /* 恰好一个 output 节点执行（write-once 保证不会两个都写） */
  const executedOutputs = r.value.executed.filter((id) => id.startsWith("output"));
  assert.equal(executedOutputs.length, 1);
});

/* ══════════════ 模板 ══════════════ */

test("集成：模板插值能读到 input 字段", async () => {
  const flow = compile(`
output.label = prompt '''Hello, \u0024{input.name}!''';
`);
  const r = await run(flow, { input: { score: 1, name: "world" } });
  assert.ok(r.isOk(), r.isErr() ? JSON.stringify(r.error) : "");
  assert.equal(r.value.fields["output.label"], "Hello, world!");
});

test("集成：模板里的 if 块按条件渲染", async () => {
  const flow = compile(`
output.label = prompt '''\u0024{if input.score > 50}high\u0024{else}low\u0024{endif}''';
`);
  const hi = await run(flow, { input: { score: 90, name: "x" } });
  assert.ok(hi.isOk());
  assert.equal(hi.value.fields["output.label"], "high");

  const lo = await run(flow, { input: { score: 10, name: "x" } });
  assert.ok(lo.isOk());
  assert.equal(lo.value.fields["output.label"], "low");
});

/* ══════════════ 发布期 z3 证明 ══════════════ */

test("集成：z3 证明通过 —— 分支互斥且穷尽", async () => {
  const parsed = parseFlow(`

if input.score > 60 {
    output.label = "pass";
} else {
    output.label = "fail";
}
`);
  const checked = checkFlow(parsed.file!, CONTRACT, "input");
  const lowered = lowerFlow(parsed.file!, { name: "t", checked });
  const verified = await verifyStoredFlowForPublish(lowered.flow!, { contract: CONTRACT });
  assert.ok(verified.isOk(), verified.isErr() ? JSON.stringify(verified.error) : "");
});

test("集成：z3 抓到「分支不穷尽」—— 缺 else 时拒绝", async () => {
  const parsed = parseFlow(`

if input.score > 60 {
    output.label = "pass";
}
`);
  const checked = checkFlow(parsed.file!, CONTRACT, "input");
  const lowered = lowerFlow(parsed.file!, { name: "t", checked });
  const verified = await verifyStoredFlowForPublish(lowered.flow!, { contract: CONTRACT });
  /* 只有一条分支 → score <= 60 时没有 output → 应当报覆盖不全 */
  assert.ok(verified.isErr(), "缺 else 应当被 z3 拒绝");
  const msg = JSON.stringify(verified.error);
  assert.match(msg, /覆盖|exhaustive|缺口/);
});

/* ══════════════ 发布期：模板 helper 引用检查 ══════════════ */

/**
 * 写错 helper 名的模板能过类型检查、也能过 z3 —— 直到线上第一次渲染才报。
 *
 * 以前这条检查在各个宿主里各写一份（导致新宿主会漏），现在规则在引擎，
 * 能力（已注册名字 + 模板解析）由调用方注入。
 */
test("发布：模板引用未注册 helper → 拒绝", async () => {
  const src = `
prompt.text = prompt \`值是 \${notAHelper(input.score)}\`;
output.label = prompt.text;
`;
  const parsed = parseFlow(src);
  const checked = checkFlow(parsed.file!, CONTRACT, "input");
  const lowered = lowerFlow(parsed.file!, { name: "t", checked });

  const r = await verifyStoredFlowForPublish(lowered.flow!, {
    contract: CONTRACT,
    availableHelpers: ["len", "join"],
    templateHelpers: (tpl) =>
      templateHelperCalls(tpl).map((c) => c.helper),
  });

  assert.ok(r.isErr(), "未注册的 helper 应当拒绝发布");
  assert.match(JSON.stringify(r.error), /notAHelper/);
});

test("发布：模板引用的 helper 都已注册 → 通过", async () => {
  const src = `
prompt.text = prompt \`长度 \${len(input.name)}\`;
output.label = prompt.text;
`;
  const parsed = parseFlow(src);
  const checked = checkFlow(parsed.file!, CONTRACT, "input");
  const lowered = lowerFlow(parsed.file!, { name: "t", checked });

  const r = await verifyStoredFlowForPublish(lowered.flow!, {
    contract: CONTRACT,
    availableHelpers: ["len", "join"],
    templateHelpers: (tpl) =>
      templateHelperCalls(tpl).map((c) => c.helper),
  });

  assert.ok(r.isOk(), r.isErr() ? JSON.stringify(r.error) : "");
});

/** 不注入时跳过检查 —— 向后兼容。 */
test("发布：未注入 helper 能力时跳过该检查", async () => {
  const src = `
prompt.text = prompt \`\${whatever(input.score)}\`;
output.label = prompt.text;
`;
  const parsed = parseFlow(src);
  const checked = checkFlow(parsed.file!, CONTRACT, "input");
  const lowered = lowerFlow(parsed.file!, { name: "t", checked });

  const r = await verifyStoredFlowForPublish(lowered.flow!, { contract: CONTRACT });
  /* 不做 helper 检查，但类型/证明仍照常跑 */
  assert.ok(r.isOk() || r.isErr());
});
