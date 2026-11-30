/**
 * **逻辑包** —— 一个目录 = 一份策略，包内文件自动可见。
 *
 * ## 要解决的问题
 *
 * 一份 flow 实际依赖三类文件（主文件、宏、提示词模板）。早先全靠手写
 * `use "prompts/x.md" as x` 挂进来，漏写就是运行期空内容。既然它们
 * 总是一起出现，就该按约定自动发现。
 */
import { test } from "node:test";
import assert from "node:assert/strict";

import { assemblePackage, type FlowPackage } from "../src/package.ts";

const MAIN = `prompt.usr = prompt '''\${prompt.sys}

\${factLines(input.facts)}''';
output.text = llm.text(profile="main", user=prompt.usr);
`;

function pkg(files: Record<string, string>, name = "demo"): FlowPackage {
  return {
    name,
    files: Object.entries(files).map(([path, content]) => ({ path, content })),
  };
}

/* ══════════════ ① 自动挂载 ══════════════ */

test("包：prompts/*.prompt 自动挂成 prompt.<文件名>，无需 use", () => {
  const r = assemblePackage(
    pkg({
      "demo.flow": MAIN,
      "prompts/sys.prompt": "你是助手。",
    }),
  );
  assert.deepEqual(r.errors, [], r.errors.map((e) => e.message).join("\n"));
  /* 自动挂载被展开成 `prompt.sys = prompt '''...'''` */
  assert.match(r.source, /prompt\.sys = prompt '''你是助手。''';/);
});

test("包：包根目录下的 .prompt 也自动挂载", () => {
  const r = assemblePackage(
    pkg({
      "demo.flow": MAIN,
      "sys.prompt": "根目录模板",
    }),
  );
  assert.deepEqual(r.errors, []);
  assert.match(r.source, /prompt\.sys = prompt '''根目录模板''';/);
});

test("包：同名 .prompt-macros 被解析成宏表", () => {
  const r = assemblePackage(
    pkg({
      "demo.flow": MAIN,
      "demo.prompt-macros": `factLines(fs) '''- \${fs}'''`,
    }),
  );
  assert.deepEqual(r.errors, []);
  assert.equal(r.macros.length, 1);
  assert.equal(r.macros[0]!.name, "factLines");
});

test("包：宏体里的 ${...} 原样保留（宏不是 flow 语法的一部分）", () => {
  const body = "- ${f.title}: ${f.value}";
  const r = assemblePackage(
    pkg({
      "demo.flow": MAIN,
      "demo.prompt-macros": `factLines(f) '''${body}'''`,
    }),
  );
  assert.deepEqual(r.errors, []);
  assert.equal(r.macros[0]!.body, body);
});

/* ══════════════ ② 错误 ══════════════ */

test("包：缺主文件 → 明确报错", () => {
  const r = assemblePackage(pkg({ "prompts/sys.prompt": "x" }));
  assert.ok(r.errors.length > 0);
  assert.match(r.errors[0]!.message, /没有主文件 demo\.flow/);
});

test("包：两个文件同名 → 自动挂载冲突要报错", () => {
  const r = assemblePackage(
    pkg({
      "demo.flow": MAIN,
      "prompts/sys.prompt": "a",
      "sys.prompt": "b",
    }),
  );
  assert.ok(r.errors.length > 0);
  assert.match(r.errors.map((e) => e.message).join("\n"), /都叫 "sys"/);
});

test("包：宏文件语法错 → 带文件名报错", () => {
  const r = assemblePackage(
    pkg({
      "demo.flow": MAIN,
      "demo.prompt-macros": "这段不是宏定义",
    }),
  );
  assert.ok(r.errors.length > 0);
  assert.equal(r.errors[0]!.file, "demo.prompt-macros");
});

/* ══════════════ ③ 与显式 use 共存 ══════════════ */

test("包：显式 use 仍然可用（别名引用不会被自动挂载干扰）", () => {
  const r = assemblePackage(
    pkg({
      "demo.flow": `use "prompts/raw.prompt" as whatever\n${MAIN}`,
      "prompts/raw.prompt": "显式引用",
    }),
  );
  assert.deepEqual(r.errors, []);
  /* 显式 use 生成 whatever，自动挂载生成 raw —— 两个都在 */
  assert.match(r.source, /prompt\.whatever = prompt '''显式引用''';/);
  assert.match(r.source, /prompt\.raw = prompt '''显式引用''';/);
});

/* ══════════════ ④ 行号映射 ══════════════ */

test("包：多行 prompt 的 origins 能指回真实文件", () => {
  /*
   * 注意：`use "x.md" as name` 生成的**第一行**是拼接行
   * （`prompt.name = prompt '''<首行>`），它的 origin 记在主文件上 ——
   * 这是 use 展开的既有限制，单行 md 文件因此无法定位。
   *
   * 真实模板都是多行的，第 2 行起都能正确映射。所以这里用多行 prompt。
   */
  const r = assemblePackage(
    pkg({
      "demo.flow": MAIN,
      "prompts/sys.prompt": "你是助手。\n第二行\n第三行",
    }),
  );
  assert.deepEqual(r.errors, []);
  assert.ok(
    r.origins.some((o) => o.file === "prompts/sys.prompt"),
    "展开后应当保留 md 文件的行归属",
  );
});