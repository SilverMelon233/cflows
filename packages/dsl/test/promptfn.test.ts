import { test } from "node:test";
import assert from "node:assert/strict";
import { renderTemplateSource } from "../src/template-render.ts";
import { parseFlow, parsePromptFns, checkResult, lowerResult } from "./_helpers.ts";
import { checkPromptFns } from "../src/checker.ts";

const CONTRACT = {
  input: { kind: "object" as const, fields: {
    facts: { kind: "array" as const, items: { kind: "object" as const, fields: {
      id: { kind: "str" as const }, title: { kind: "str" as const }, value: { kind: "str" as const },
    } } },
    scene: { kind: "str" as const },
  } },
  output: { text: { kind: "str" as const } },
};

const FLOW = 'output.text = `${factLines(input.facts)}`;\n';

function compile(fnSrc: string, flow = FLOW) {
  const p = parseFlow(flow);
  assert.ok(p.isOk(), "flow parse 应通过");
  const pf = parsePromptFns(fnSrc);
  assert.ok(pf.isOk(), "promptfn parse 应通过");
  const checked = checkResult(p.value, CONTRACT as never, "input", [], pf.value);
  return { file: p.value, fns: pf.value, checked };
}

test("promptfn 模板体：定义 + 调用通过类型检查", () => {
  const { checked } = compile(
    "promptfn factLines(facts: input.facts):\n  '''${for f in facts}- [${f.id}] ${f.title}: ${f.value}\n${endfor}'''\n",
  );
  assert.deepEqual(checked.errors.map((e) => e.message), []);
});

test("promptfn 参数类型不符 → 报错", () => {
  const p = parseFlow('output.text = `${factLines(input.scene)}`;\n');
  const pf = parsePromptFns("promptfn factLines(facts: input.facts):\n  '''x'''\n");
  const r = checkResult(p.value, CONTRACT as never, "input", [], pf.value);
  assert.ok(r.errors.some((e) => /参数.*类型不符/.test(e.message)), "应报参数类型错误");
});

test("promptfn 表达式体：返回绑定 + 类型一致", () => {
  const { checked } = compile(
    "promptfn firstId(facts: input.facts) -> input.facts[0]:\n  facts[0]\n",
    "t = firstId(input.facts);\noutput.text = t.id;\n",
  );
  assert.deepEqual(checked.errors.map((e) => e.message), []);
});

test("promptfn 表达式体返回类型不符 → 报错", () => {
  const { checked } = compile(
    "promptfn bad(facts: input.facts) -> input.facts[0]:\n  facts\n",
  );
  assert.ok(checked.errors.some((e) => /返回类型|表达式体类型/.test(e.message)));
});

test("promptfn 模板体 + 非 str 返回绑定 → 报错", () => {
  const { checked } = compile(
    "promptfn bad(facts: input.facts) -> input.facts[0]:\n  '''x'''\n",
  );
  assert.ok(checked.errors.some((e) => /模板体.*str|模板体只能/.test(e.message)));
});

test("promptfn 顺序无关：a 用 b、b 用 a（互相引用）", () => {
  // a 定义在前但引用 b；b 定义在后 —— 顺序无关，应可解析
  const { checked } = compile(
    "promptfn a(facts: input.facts):\n  '''A:${b(input.facts)}'''\n\n" +
      "promptfn b(facts: input.facts):\n  '''B'''\n",
    "output.text = `${a(input.facts)}`;\n",
  );
  // 只验证 a 引用（后定义的）b 不报「未知函数」
  assert.ok(!checked.errors.some((e) => /未知函数|未知.*b/.test(e.message)), JSON.stringify(checked.errors));
});

test("promptfn 互相引用（a↔b）→ 编译期报循环依赖错误", () => {
  const p = parseFlow("output.text = `${a(input.facts)}`;\n");
  const pf = parsePromptFns(
    "promptfn a(facts: input.facts):\n  '''A${b(input.facts)}'''\n\n" +
      "promptfn b(facts: input.facts):\n  '''B${a(input.facts)}'''\n",
  );
  const r = checkResult(p.value, CONTRACT as never, "input", [], pf.value);
  assert.ok(
    r.errors.some((e) => /递归|循环依赖/.test(e.message)),
    "自环 a↔b 应被编译期拒绝：" + JSON.stringify(r.errors.map((e) => e.message)),
  );
});

test("promptfn 自递归 a→a → 编译期报错", () => {
  const p = parseFlow("output.text = `${a(input.facts)}`;\n");
  const pf = parsePromptFns("promptfn a(facts: input.facts):\n  '''A${a(input.facts)}'''\n");
  const r = checkResult(p.value, CONTRACT as never, "input", [], pf.value);
  assert.ok(r.errors.some((e) => /递归|循环依赖/.test(e.message)));
});

test("promptfn 进入 lower 的 macros，模板体渲染正确", () => {
  const { file, fns, checked } = compile(
    "promptfn factLines(facts: input.facts):\n  '''${for f in facts}- [${f.id}] ${f.title}: ${f.value}\n${endfor}'''\n",
  );
  const lowered = lowerResult(file, { name: "t", checked, macros: [], promptFns: fns });
  assert.deepEqual(lowered.errors.map((e) => e.message), []);
  const macros = lowered.macros;
  assert.ok(macros.has("factLines"));
  const facts = [
    { id: "1", title: "姓名", value: "小明" },
    { id: "2", title: "年级", value: "二年级" },
  ];
  const out = renderTemplateSource("${factLines(input.facts)}", (f) => (f === "input.facts" ? facts : undefined), {
    macros: macros as never,
  });
  assert.match(out, /\[1\] 姓名: 小明/);
  assert.match(out, /\[2\] 年级: 二年级/);
});

// ── 单独编译（不依赖 flow）──

test("单个 promptfn 可脱离 flow 单独编译通过", () => {
  const pf = parsePromptFns(
    "promptfn factLines(facts: input.facts):\n  '''${for f in facts}${f.id}${endfor}'''\n",
  );
  assert.ok(pf.isOk(), pf.isErr() ? JSON.stringify(pf.error.diagnostics) : "");
  const r = checkPromptFns(pf.value, CONTRACT as never);
  assert.ok(r.isOk(), r.isErr() ? JSON.stringify(r.error.diagnostics) : "");
  assert.deepEqual(r.value.errors.map((e) => e.message), []);
});

test("单独编译：类型不对只报该函数自己的错", () => {
  const pf = parsePromptFns(
    "promptfn good(facts: input.facts):\n  '''${for f in facts}${f.id}${endfor}'''\n\n" +
      "promptfn bad(scene: input.scene):\n  '''${for x in scene}${x}${endfor}'''\n",
  );
  assert.ok(pf.isOk(), pf.isErr() ? JSON.stringify(pf.error.diagnostics) : "");
  const r = checkPromptFns(pf.value, CONTRACT as never);
  assert.ok(r.isErr(), "应报 bad 的错误");
  const errs = r.isErr() ? r.error.diagnostics.map((e) => e.message) : [];
  assert.ok(errs.length >= 1, "应报 bad 的错误");
  assert.ok(errs.every((e) => !/good/.test(e)), "不应牵连 good：" + JSON.stringify(errs));
});

test("单独编译：返回类型不符单独报错", () => {
  const pf = parsePromptFns(
    "promptfn bad(facts: input.facts) -> input.facts[0]:\n  facts\n",
  );
  const r = checkPromptFns(pf.value, CONTRACT as never);
  assert.ok(r.isErr());
  assert.ok(r.error.diagnostics.some((e) => /返回类型|表达式体类型/.test(e.message)));
});
