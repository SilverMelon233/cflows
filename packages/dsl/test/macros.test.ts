/**
 * **`.macros` 文件格式** —— 宏的唯一定义处。
 *
 * ## 为什么宏要独立成一种文件
 *
 * 宏是纯文本替换：不产生节点、不参与类型、不进 DAG。曾经它是 `.flow`
 * 的顶层语句（`prompt_macro`），有两个问题：
 *
 *   ① 语法上混淆 —— 看起来像 flow 语句，其实完全不在编译链路上
 *   ② 复用不了 —— `.flow` 是「一个场景的一份策略」，宏却常被多个场景共用
 *
 * 所以宏有自己的扩展名与语法：
 *
 * ```text
 * factLines(facts) '''
 * ${for f in facts}- ${f.title}: ${f.value}
 * ${endfor}
 * '''
 * ```
 *
 * 注意**没有关键字** —— 文件本身就是「宏的集合」。
 */
import { test } from "node:test";
import assert from "node:assert/strict";

import { parseMacros, emitMacros } from "../src/macros.ts";
import { parseFlow } from "../src/parser.ts";

/* ══════════════ ① 基本形态 ══════════════ */

test("macros：单个宏，单行正文", () => {
  const r = parseMacros(`fmt(x) '''- \${x}'''`);
  assert.deepEqual(r.errors, []);
  assert.equal(r.macros.length, 1);
  assert.equal(r.macros[0]!.name, "fmt");
  assert.deepEqual([...r.macros[0]!.params], ["x"]);
  assert.equal(r.macros[0]!.body, "- ${x}");
});

test("macros：多行正文，正文里的缩进与换行原样保留", () => {
  const r = parseMacros(`facts(fs) '''
${'${for f in fs}'}- ${'${f.title}'}: ${'${f.value}'}
${'${endfor}'}'''`);
  assert.deepEqual(r.errors, []);
  assert.equal(r.macros[0]!.body, "\n${for f in fs}- ${f.title}: ${f.value}\n${endfor}");
});

test("macros：多个宏，空行与注释被跳过", () => {
  const r = parseMacros(`
# 这是注释
a(x) '''A'''

# 另一个
b() '''B'''
`);
  assert.deepEqual(r.errors, []);
  assert.deepEqual(r.macros.map((m) => m.name), ["a", "b"]);
  assert.deepEqual([...r.macros[1]!.params], [], "b 无参数");
});

test("macros：参数列表（含空格）", () => {
  const r = parseMacros(`f(p, q , r) '''x'''`);
  assert.deepEqual([...r.macros[0]!.params], ["p", "q", "r"]);
});

/* ══════════════ ② 错误 ══════════════ */

test("macros：正文没闭合 → 报错并指到起始行", () => {
  const r = parseMacros(`a(x) '''没闭合`);
  assert.equal(r.macros.length, 0);
  assert.match(r.errors[0]!.message, /没有闭合/);
  assert.equal(r.errors[0]!.line, 1);
});

test("macros：写成 flow 语句 → 明确报错", () => {
  const r = parseMacros(`output.x = 1;`);
  assert.equal(r.macros.length, 0);
  assert.match(r.errors[0]!.message, /应当是宏定义/);
});

test("macros：重复定义", () => {
  const r = parseMacros(`a() '''1'''\na() '''2'''`);
  assert.match(r.errors[0]!.message, /重复定义/);
});

test("macros：参数不是标识符", () => {
  const r = parseMacros(`a(x.y) '''1'''`);
  assert.match(r.errors[0]!.message, /不是合法标识符/);
});

/* ══════════════ ③ 与 .flow 的边界 ══════════════ */

test(".flow 里写 prompt_macro → 报错并指路到 .prompt-macros", () => {
  const r = parseFlow(`prompt_macro fmt(x) '''A''';
output.text = "x";
`);
  assert.equal(r.file, null);
  assert.ok(r.errors.length > 0);
  const msg = r.errors.map((e) => e.message).join("\n");
  assert.match(msg, /\.prompt-macros/, "应当告诉用户去建 .macros 文件");
});

test(".flow 不再认识 prompt_macro（去掉它就能编译）", () => {
  const ok = parseFlow(`output.text = "x";`);
  assert.deepEqual(ok.errors, []);
  assert.ok(ok.file);
});

/* ══════════════ ④ 序列化往返 ══════════════ */

test("emitMacros：序列化后能被 parseMacros 读回", () => {
  const input = [
    { name: "a", params: ["x"], body: "- ${x}" },
    { name: "b", params: [] as string[], body: "多行\n正文" },
  ];
  const src = emitMacros(input);
  const back = parseMacros(src);
  assert.deepEqual(back.errors, []);
  assert.equal(back.macros.length, 2);
  assert.equal(back.macros[0]!.body, "- ${x}");
  assert.equal(back.macros[1]!.body, "多行\n正文");
});