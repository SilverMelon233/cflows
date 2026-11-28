/**
 * 空 prompt 必须被拦住 —— 回归测试。
 *
 * ## 为什么值得单独一个文件
 *
 * 「模板没渲染出内容」这类错误**不会自己暴露**：
 *
 *   编译通过 ✓   运行不报错 ✓   响应结构合法 ✓
 *
 * 但模型收到的是空输入，只能靠 system prompt 里的示例去猜，于是输出
 * 「格式对、内容错」—— 判定全错却看不出来。
 *
 * 实测踩过：`storedToDeclared` 漏传 `templateRefs` 时，prompt 节点推导不出
 * inputs（`inputs: []`），`${input.query}` 全取不到 → user prompt 只有
 * 1 个字符。同一份数据 3 次跑出 3 种档位判定，排查时先误判成「模型不稳定」。
 *
 * 所以引擎在调用模型前必须拦：**空 user prompt = 定义错误 = fatal**，
 * 而不是把空串发给模型。
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { ok } from "neverthrow";

import { parseFlow } from "../../dsl/src/parser.ts";
import { checkFlow } from "../../dsl/src/checker.ts";
import { lowerFlow } from "../../dsl/src/lower.ts";
import { templateFieldRefs, templateLocalNames } from "../../dsl/src/template-refs.ts";
import { storedToDeclared } from "../src/to-declared.ts";
import { runDeclaredFlow } from "../src/define.ts";
import type { FlowContract } from "../../schema/src/field-types.ts";

const CONTRACT: FlowContract = {
  input: { kind: "object", fields: { q: { kind: "str" } } },
  output: { text: { kind: "str" } },
};

/*
 * `usr` 模板**只有变量**，没有任何固定文字 —— 这样「取不到字段」时
 * 渲染结果就是空串，正是实测踩过的形态（user prompt = 1 个字符）。
 *
 * 如果模板里有固定前缀（`用户输入: ${...}`），取不到时还剩
 * `用户输入: `，trim 后非空，就不该被拦 —— 那种情况模型仍能工作。
 */
const SRC = `
prompt.sys = prompt \`系统提示\`;
prompt.usr = prompt \`\${input.q}\`;
output.text = llm.text(profile="main", system=prompt.sys, user=prompt.usr);
`;

/** 编译到 StoredFlow（不物化）。 */
function lower() {
  const parsed = parseFlow(SRC);
  assert.deepEqual(parsed.errors, [], "应当能解析");
  const checked = checkFlow(parsed.file!, CONTRACT, "input");
  assert.deepEqual(checked.errors.map((e) => e.message), [], "应当通过检查");
  const lowered = lowerFlow(parsed.file!, { name: "t", checked });
  assert.deepEqual(lowered.errors.map((e) => e.message), [], "应当能 lower");
  return lowered.flow!;
}

/** 物化：分别用「正确」和「漏传 templateRefs」两种方式。 */
function declare(withRefs: boolean) {
  const flow = lower();
  const d = storedToDeclared(
    flow,
    withRefs
      ? {
          contract: CONTRACT,
          templateRefs: (tpl: string) => ({
            fields: templateFieldRefs(tpl),
            locals: templateLocalNames(tpl),
          }),
        }
      : { contract: CONTRACT },
  );
  assert.ok(d.isOk(), d.isErr() ? d.error : "");
  return d.value;
}

/**
 * 关键前提：**漏传 `templateRefs` 时，prompt 节点的 inputs 是空的。**
 *
 * 这是那个 bug 的机理 —— 节点不知道自己该订阅哪些字段，渲染时全部取不到。
 * 先把这个事实钉住，下面的断言才有意义。
 */
test("漏传 templateRefs → prompt 节点 inputs 为空", () => {
  const bad = declare(false);
  const promptNodes = bad.nodes.filter((n) => n.kind === "prompt");
  assert.ok(promptNodes.length > 0, "应当有 prompt 节点");
  for (const n of promptNodes) {
    assert.deepEqual(
      Object.keys((n as { inputs?: Record<string, unknown> }).inputs ?? {}),
      [],
      "漏传 templateRefs 时不该订阅到任何字段",
    );
  }

  /*
   * 正确物化时，**只订阅模板里真正用到的字段**：
   *   promptPromptSys 用不到 input.q → inputs 为空
   *   promptPromptUsr 用了 input.q   → 订阅 input.q
   */
  const good = declare(true);
  const withRefs = good.nodes.filter((n) => n.kind === "prompt") as {
    id: string;
    inputs?: Record<string, unknown>;
  }[];
  const usr = withRefs.find((n) => n.id.includes("Usr"));
  assert.ok(usr, "应当有 usr 节点");
  assert.deepEqual(Object.keys(usr.inputs ?? {}), ["input.q"], "正确的 prompt 应订阅 input.q");
});

test("漏传 templateRefs → 运行期直接失败（不再静默发空 prompt）", async () => {
  let llmCalls = 0;

  const res = await runDeclaredFlow(declare(false), { input: { q: "hello" } }, {
    ctx: {},
    renderPrompt: (node: { template: string }, input: Record<string, unknown>) => {
      /* 与宿主同一套渲染规则：按完整路径查，查不到返回 undefined */
      return node.template.replace(/\$\{([^}]+)\}/g, (_m, raw: string) => {
        const path = raw.trim();
        const v = input[path];
        return v === undefined ? "" : String(v);
      });
    },
    callLlm: async () => {
      llmCalls++;
      return ok({ value: "不应被调用" }) as never;
    },
  } as never);

  assert.ok(res.isErr(), "空 prompt 必须让 flow 失败");
  assert.equal(llmCalls, 0, "空 prompt 不该发给模型");
  assert.match(JSON.stringify(res.error), /prompt 为空/);
});

test("正确物化 → 正常运行（prompt 非空）", async () => {
  let seenUser = "";

  const res = await runDeclaredFlow(declare(true), { input: { q: "hello" } }, {
    ctx: {},
    renderPrompt: (node: { template: string }, input: Record<string, unknown>) => {
      return node.template.replace(/\$\{([^}]+)\}/g, (_m, raw: string) => {
        const v = input[raw.trim()];
        return v === undefined ? "" : String(v);
      });
    },
    callLlm: async (req: { user: string }) => {
      seenUser = req.user;
      return ok({ value: "ok" }) as never;
    },
  } as never);

  assert.ok(res.isOk(), res.isErr() ? JSON.stringify(res.error) : "");
  assert.match(seenUser, /hello/, "prompt 应当包含输入字段");
});