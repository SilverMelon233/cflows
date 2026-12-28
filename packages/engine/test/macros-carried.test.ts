/**
 * **宏表必须在物化时被搬过去** —— 回归测试。
 *
 * ## 这个 bug 的形态
 *
 * `prompt_macro` 定义在 flow 顶层，随 `StoredFlow.macros` 持久化。
 * 但 `toDeclared()` 构造返回值时**只搬了 nodes / fieldTypes**，漏了 macros：
 *
 *   StoredFlow.macros   ✅ 有（存进库了、编译也过了）
 *   DeclaredFlow.macros ❌ undefined（运行期读不到）
 *
 * 于是 `${factLines(input.facts)}` 被渲染成**空串** —— 整个「学情字段」
 * 段落从 prompt 里消失。
 *
 * ## 为什么极具迷惑性
 *
 *   编译通过 ✓   运行不报错 ✓   响应结构合法 ✓
 *
 * 但模型看不到任何事实，只能靠标题和 system prompt 猜。表现是
 * 「同一份输入两次生成出互相矛盾的结论」—— 很容易误判成模型不稳定。
 *
 * 所以这里同时钉住两件事：
 *   ① 物化后的宏表非空
 *   ② 用它渲染时，事实真的出现在输出里
 */
import { test } from "node:test";
import assert from "node:assert/strict";

import { parseFlow, parsePromptFns, checkResult, lowerResult } from "../../dsl/test/_helpers.ts";
import { templateFieldRefs, templateLocalNames } from "../../dsl/src/template-refs.ts";
import { renderTemplateSource } from "../../dsl/src/template-render.ts";
import { storedToDeclared } from "../src/to-declared.ts";
import type { FlowContract } from "../../schema/src/field-types.ts";

const CONTRACT: FlowContract = {
  input: {
    kind: "object",
    fields: {
      facts: {
        kind: "array",
        items: {
          kind: "object",
          fields: {
            id: { kind: "str" },
            title: { kind: "str" },
            description: { kind: "str" },
            value: { kind: "str", nullish: true },
          },
        },
      },
    },
  },
  output: { text: { kind: "str" } },
};

/*
 * 宏体刻意带 description 与「空值/缺失」两种分支 —— 它们正是
 * 「事实有没有被完整带出」的判据。
 */
/*
 * 宏**不在 `.flow` 里定义** —— 它有自己的文件格式 `.macros`。
 * 这里手工构造宏体（与 `.macros` 解析出来的结构一致），通过
 * `lowerFlow({ macros })` 注入。
 */
const MACRO_BODY =
  "\${for __f in facts}- [\${__f.id}] \${__f.title}: " +
  "\${if __f.value == null}**缺失**\${else if len(trim(__f.value)) > 0}\${__f.value}\${else}【空值】\${endif}" +
  "\${if len(trim(__f.description)) > 0}\n    > \${__f.description}\${endif}\n" +
  "\${endfor}";

/* promptfn（模板体）— lower 会把它并入 StoredFlow.macros（运行期渲染查表） */
const PROMPTFN_SRC = `promptfn factLines(facts: input.facts):\n  \'\'\'${MACRO_BODY}\'\'\'`;
const PROMPTFNS = (() => {
  const r = parsePromptFns(PROMPTFN_SRC);
  assert.ok(r.isOk(), "promptfn parse 应通过");
  return r.value;
})();

const SRC = `
p.usr = prompt '''# 学情字段
\${factLines(input.facts)}''';

output.text = llm.text(profile="main", user=p.usr);
`;

function lowered() {
  const parsed = parseFlow(SRC);
  assert.ok(parsed.isOk(), "应当能解析");
  const checked = checkResult(parsed.value, CONTRACT, "input", PROMPTFNS);
  assert.deepEqual(checked.errors.map((e) => e.message), [], "应当通过检查");
  const r = lowerResult(parsed.value, { name: "t", checked, promptFns: PROMPTFNS });
  assert.deepEqual(r.errors.map((e) => e.message), [], "应当能 lower");
  return r;
}

test("lower：promptfn 进入 StoredFlow.macros（运行期查表）", () => {
  const flow = lowered().flow!;
  assert.ok(flow.macros, "StoredFlow 应当带宏表");
  assert.ok(flow.macros["factLines"], "应当有 factLines");
  assert.deepEqual([...flow.macros["factLines"]!.params], ["facts"]);
});

test("toDeclared：宏表被搬进 DeclaredFlow（本次修复的缺陷）", () => {
  const flow = lowered().flow!;
  const d = storedToDeclared(flow, {
    contract: CONTRACT,
    templateRefs: (tpl: string) => ({
      fields: templateFieldRefs(tpl),
      locals: templateLocalNames(tpl),
    }),
  });
  assert.ok(d.isOk(), d.isErr() ? d.error : "");

  /*
   * 关键断言：漏搬家时这里是 undefined，运行期宏全部渲染成空串。
   */
  assert.ok(d.value.macros, "DeclaredFlow 必须带宏表");
  assert.ok(d.value.macros["factLines"], "宏 factLines 必须被搬过去");
});

test("端到端：用搬过来的宏渲染，事实必须出现在输出里", () => {
  const flow = lowered().flow!;
  const d = storedToDeclared(flow, {
    contract: CONTRACT,
    templateRefs: (tpl: string) => ({
      fields: templateFieldRefs(tpl),
      locals: templateLocalNames(tpl),
    }),
  });
  assert.ok(d.isOk());

  const macros = new Map(
    Object.entries(d.value.macros ?? {}).map(([k, v]) => [k, v]),
  );
  const tpl = flow.nodes.find((n) => n.id === "promptPUsr")!.template;

  const facts = [
    { id: "601309", title: "课堂巩固状态", description: "未提交、已提交、已批改等。", value: "未提交" },
    { id: "601803", title: "客观题正确率", description: "客观题正确率。", value: "" },
    { id: "601955", title: "用户累计出勤率", description: "用户累计出勤率。", value: null },
  ];
  const out = renderTemplateSource(tpl, (p) => (p === "input.facts" ? facts : undefined), {
    macros: macros as never,
  });

  /* 事实的四个要素：id、标题、值、description */
  assert.match(out, /\[601309\] 课堂巩固状态: 未提交/);
  assert.match(out, /> 未提交、已提交、已批改等。/);
  /* 三种「假值」语义分开 */
  assert.match(out, /客观题正确率: 【空值】/);
  assert.match(out, /用户累计出勤率: \*\*缺失\*\*/);

  /* 如果宏没被搬过去，渲染结果是空的 —— 这条断言就是那个 bug 的报警器 */
  assert.doesNotMatch(out, /# 学情字段\s*$/, "学情字段段落不能是空的");
});
