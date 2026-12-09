/**
 * **多文件 AST**：`parsePackage` 把装配 → 解析 → 位置回填一步做完。
 *
 * ## 要解决的问题
 *
 * 多文件包在装配时被展开成一份合并源码，`parseFlow` 给出的是**合并后行号**
 * （比如 10290 行）。用户看到这种行号无法定位到自己的文件。
 *
 * `parsePackage` 在解析后，用 `origins` 把 AST 里每个 `Pos` 和每条诊断的
 * 位置**还原成「原文件 + 原文件行号」**（`stampOrigins`），这是「多文件
 * aware 的 AST」，且不改 parser/lower 语义。
 */
import { test } from "node:test";
import assert from "node:assert/strict";

import { parsePackage, type PackageParseResult } from "../src/package.ts";
import type { FlowPackage } from "../src/package.ts";
import type { Pos } from "../src/ast.ts";
import { checkResult } from "./_helpers.ts";

const CONTRACT: any = {
  input: { kind: "object", fields: { x: { kind: "str" } } },
  output: { text: { kind: "str" } },
};

function pkg(files: Record<string, string>): FlowPackage {
  return {
    name: "reply",
    files: Object.entries(files).map(([path, content]) => ({ path, content })),
  };
}

/** 成功取 value，失败取 partial（recoverable）/ 空壳（fatal）。 */
function parsePackageOk(p: FlowPackage): PackageParseResult {
  const r = parsePackage(p);
  if (r.isOk()) return r.value;
  return r.error.severity === "recoverable"
    ? r.error.partial
    : { file: null, source: "", macros: [], promptFns: [], errors: r.error.diagnostics as PackageParseResult["errors"] };
}

/** 深度找第一个满足断言的 Pos（用于验证 AST 节点位置）。 */
function collectPos(node: unknown, out: Pos[] = []): Pos[] {
  if (node === null || typeof node !== "object") return out;
  if (typeof (node as Pos).line === "number" && typeof (node as Pos).column === "number") {
    out.push(node as Pos);
    return out;
  }
  for (const v of Object.values(node as Record<string, unknown>)) {
    if (Array.isArray(v)) for (const x of v) collectPos(x, out);
    else collectPos(v, out);
  }
  return out;
}

/* ══════════════ ① AST 节点带上真实文件 + 原行号 ══════════════ */

test("多文件 AST：主文件的语句 pos 指回 .flow 的原行号", () => {
  const r = parsePackageOk(
    pkg({
      /* prompt 语句在装配后会被插到最前面，导致后续语句在合并源码里偏移。
       * 回填后应当仍是 .flow 里的第 2 行。 */
      "reply.flow": "cases = [];\noutput.text = prompt.reply;",
      "prompts/reply.prompt": "第一行\n第二行",
    }),
  );
  assert.ok(r.file, "应当解析成功");

  const assign = r.file!.stmts.find(
    (s) => s.kind === "assign" && s.targets.some((t) => t.path === "output.text"),
  );
  assert.ok(assign, "应当有 output.text 赋值");
  assert.equal(assign!.pos.file, "reply.flow");
  assert.equal(assign!.pos.line, 2, "行号应是 .flow 里的原第 2 行，而不是合并后偏移行");
});

/* ══════════════ ② 模板正文来自 .prompt，pos 指向那个文件 ══════════════ */

test("多文件 AST：模板表达式 pos 指向 .prompt 文件", () => {
  const r = parsePackageOk(
    pkg({
      "reply.flow": "output.text = prompt.reply;",
      "prompts/reply.prompt": "你好 ${input.x}",
    }),
  );
  assert.ok(r.file);
  const posList = collectPos(r.file);
  const fromPrompt = posList.find((p) => p.file === "prompts/reply.prompt");
  assert.ok(fromPrompt, "应有节点的位置指回 prompts/reply.prompt");
});

/* ══════════════ ③ 模板正文里的类型/语法错误指回 .prompt 的具体行 ══════════════ */

test("多文件 AST：模板正文错误指回 .prompt 的具体行", () => {
  const r = parsePackageOk(
    pkg({
      "reply.flow": "output.text = prompt.reply;",
      /* 第 2 行的 for 不完整 → 模板解析失败，应定位到第 2 行 */
      "prompts/reply.prompt": "ok\nbad ${for x in\nmore",
    }),
  );
  assert.ok(r.file);
  const c = checkResult(r.file!, CONTRACT, "input");
  assert.ok(c.errors.length > 0, "应当报模板错误");
  const e = c.errors[0]!;
  assert.equal(e.file, "prompts/reply.prompt", "错误应归到 .prompt 文件");
  assert.equal(e.line, 2, "错误应指向 .prompt 的第 2 行");
});

/* ══════════════ ④ 单文件包：行为不变（无 file 或为 null） ══════════════ */

test("多文件 AST：单文件编译仍可用", () => {
  const r = parsePackageOk(
    pkg({
      "reply.flow": "output.text = prompt `x`;",
    }),
  );
  assert.ok(r.file, "单文件也应当解析成功");
  assert.equal(r.errors.length, 0);
});
