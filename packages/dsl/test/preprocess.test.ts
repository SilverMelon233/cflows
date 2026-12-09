/**
 * `use` 预处理器。
 *
 * ## 它解决什么
 *
 * `reply_planned.flow` 有 5412 行，其中 **97% 是 prompt 正文**。真正的
 * 流程逻辑只有几十行，被埋在几千行提示词里。
 *
 * `use` 让 prompt 正文和宏定义拆到独立文件，编译期合并成等价单文件：
 *
 *     scene_message_gen.flow          流程逻辑
 *     prompts/planning_system.md      提示词正文
 *     macros/common.flow              宏定义
 *
 * ## 关键：存储层不变
 *
 * 合并在**编译期**完成，`StoredFlow` 仍然自包含全部 prompt 正文。所以
 * 发布快照天然冻结，engine 也不需要额外读文件。
 */
import { test } from "node:test";
import assert from "node:assert/strict";

import { expandUse, originOf, type FileReader } from "../src/preprocess.ts";
import type { FlowContract } from "../../schema/src/field-types.ts";
import { parseFlow, checkResult, lowerResult } from "./_helpers.ts";

/** 内存文件系统 —— 测试不该依赖真实磁盘。 */
function memReader(files: Record<string, string>): FileReader {
  return {
    read(spec: string): string | null {
      return spec in files ? files[spec]! : null;
    },
  };
}

const CONTRACT: FlowContract = {
  input: { kind: "object", fields: { q: { kind: "str" } } },
  output: { text: { kind: "str" } },
};

/* ══════════════ 一、基本展开 ══════════════ */

test("use ... as：内容变成 prompt 变量", () => {
  /* 生成的是 `prompt.mySys`，调用方写 `prompt.mySys` */
  const r = expandUse(`use "sys.md" as mySys\noutput.text = prompt mySys;`, {
    reader: memReader({ "sys.md": "你是助手。" }),
  });

  assert.deepEqual(r.errors, []);
  /*
   * 首行紧跟引号（不多出换行）—— 否则渲染出的 prompt 会多一个 \n，
   * 与原文件内容不一致。
   */
  assert.equal(
    r.source,
    `prompt.mySys = prompt '''你是助手。''';\noutput.text = prompt mySys;`,
  );
});

test("use（不带 as）：内容直接内联", () => {
  const r = expandUse(`use "macros.flow"\noutput.text = prompt \`x\`;`, {
    reader: memReader({ "macros.flow": 'prompt_macro a(x) \'\'\'A${x}\'\'\';' }),
  });

  assert.deepEqual(r.errors, []);
  assert.match(r.source, /prompt_macro a\(x\)/);
});

/* ══════════════ 二、错误处理 ══════════════ */

test("文件不存在 → 明确报错（不静默跳过）", () => {
  const r = expandUse(`use "nope.md" as x\noutput.text = prompt x;`, {
    reader: memReader({}),
  });
  assert.equal(r.errors.length, 1);
  assert.match(r.errors[0]!.message, /不存在：nope\.md/);
});

test("名字重复绑定 → 报错", () => {
  const r = expandUse(`use "a.md" as same\nuse "b.md" as same`, {
    reader: memReader({ "a.md": "A", "b.md": "B" }),
  });
  assert.ok(r.errors.length > 0);
  assert.match(r.errors[0]!.message, /重复绑定/);
});

test("循环 use → 报错而不是无限递归", () => {
  const r = expandUse(`use "a.flow"`, {
    reader: memReader({ "a.flow": 'use "a.flow"' }),
    maxDepth: 8,
  });
  assert.ok(r.errors.length > 0);
  assert.match(r.errors[0]!.message, /循环 use|嵌套超过/);
});

/* ══════════════ 三、行号映射 ══════════════ */

test("行号映射：内容行归到被引用的文件", () => {
  const r = expandUse(`use "sys.md" as s`, {
    reader: memReader({ "sys.md": "第一行\n第二行" }),
  });

  /*
   * 第 1 行是 `p.s = prompt '''第一行`（内容首行拼在引号后）
   * 第 2 行是 `第二行''';`
   *
   * 首行归属到**被引用文件第 1 行**：`prompt.x = prompt '''` 前缀是合成的，
   * 真正的内容来自 `sys.md:1`。模板正文起点的位置因此能回溯到 `.md`，
   * 报错行号才准（否则会误指到 `use` 所在的 .flow 行）。
   */
  assert.deepEqual(originOf(r.origins, 1), { file: "sys.md", line: 1 });
  assert.deepEqual(originOf(r.origins, 2), { file: "sys.md", line: 2 });
});

/* ══════════════ 四、与编译链贯通 ══════════════ */

/**
 * 核心断言：展开后的源码能**直接走完** parse → check → lower，
 * 且 lower 出来的 StoredFlow 自包含 prompt 正文（不是引用）。
 */
test("展开后可直接编译；StoredFlow 仍是自包含的", () => {
  const r = expandUse(
    /* `use ... as sys` 生成 `prompt.sys`，所以调用方写 `prompt.sys` */
    `use "sys.md" as sys
p.usr = prompt \`\${input.q}\`;
output.text = llm.text(profile="main", system=prompt.sys, user=p.usr);`,
    { reader: memReader({ "sys.md": "你是规划员。" }) },
  );
  assert.deepEqual(r.errors, []);

  const parsed = parseFlow(r.source);
  assert.ok(parsed.isOk(), "展开结果应当能解析");

  const checked = checkResult(parsed.value, CONTRACT, "input");
  assert.deepEqual(checked.errors.map((e) => e.message), [], "应当通过检查");

  const lowered = lowerResult(parsed.value, { name: "t", checked });
  assert.deepEqual(lowered.errors.map((e) => e.message), [], "应当能 lower");

  /*
   * 关键：模板正文**存在 StoredFlow 里**，不是文件引用。
   * 这样发布快照天然冻结 —— 有人改了 sys.md 不影响已发布版本。
   */
  const prompts = (lowered.flow!.nodes ?? []).filter((n) => n.kind === "prompt");
  const sys = prompts.find((n) => (n as { template: string }).template.includes("你是规划员"));
  assert.ok(sys, "prompt 正文应当在 StoredFlow 里");
});

/* ══════════════ 五、无 use 时行为不变 ══════════════ */

test("没有 use 的源码 → 原样返回（现有 flow 不受影响）", () => {
  const src = `output.text = prompt \`x\`;`;
  const r = expandUse(src, { reader: memReader({}) });
  assert.equal(r.source, src);
  assert.deepEqual(r.errors, []);
});