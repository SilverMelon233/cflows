import { test } from "node:test";
import assert from "node:assert/strict";
import { translateError, translateErrors } from "../src/i18n.ts";

test("有 code：按 locale 翻译，插 params", () => {
  const e = { line: 3, column: 5, message: "未知字段：input.x", code: "unknown-field" as const, params: { field: "input.x" } };
  assert.equal(translateError(e, "zh"), "3:5 未知字段：input.x");
  assert.equal(translateError(e, "en"), "3:5 Unknown field: input.x");
});

test("无 code：回退 message（不空）", () => {
  const e = { line: 1, column: 1, message: "某条没有 code 的中文错误" };
  assert.equal(translateError(e, "en"), "1:1 某条没有 code 的中文错误");
});

test("translateErrors 批量", () => {
  const es = [
    { line: 1, column: 1, message: "", code: "name-taken" as const, params: { name: "len" } },
    { line: 2, column: 2, message: "", code: "unknown-function" as const, params: { fn: "f" } },
  ];
  assert.deepEqual(translateErrors(es, "en"), ["1:1 Name \"len\" is already taken; cannot be used as a field/variable", "2:2 Unregistered function: f"]);
});

/* ══════════════ 诊断真的挂上了 code ══════════════ */

import { parsePackage } from "../src/package.ts";
import { checkResult } from "./_helpers.ts";

const CONTRACT: any = {
  input: { kind: "object", fields: { n: { kind: "int" }, s: { kind: "str" } } },
  output: { text: { kind: "str" } },
};

function codes(main: string): { code?: string; message: string }[] {
  const r = parsePackage({ name: "t", files: [{ path: "t.flow", content: main }] } as any);
  const res: any = r.isOk() ? r.value : r.error.partial;
  if (!res.file) return res.errors.map((e: any) => ({ code: e.code, message: e.message }));
  return checkResult(res.file, CONTRACT, "input").errors.map((e) => ({
    code: e.code,
    message: e.message,
  }));
}

test("诊断带 code：未知函数/类型冲突/混合数组/重复键/条件语义", () => {
  const has = (main: string, code: string) => {
    const list = codes(main);
    assert.ok(list.some((e) => e.code === code), `${code} 未出现：${JSON.stringify(list)}`);
  };
  has("x = 1;\nx = \"s\";\noutput.text = \"y\";", "field-type-conflict");
  has('x = [1, "a"];\noutput.text = "y";', "array-elem-mismatch");
  has("x = {a: 1, a: 2};\noutput.text = \"y\";", "object-duplicate-key");
  has('if input.s > "a": output.text = "y";', "cond-ordering-type");
  has("x = [];\noutput.text = \"y\";", "type-unresolved");
});

test("带 code 的诊断能翻译成英文", () => {
  const list = codes('x = [1, "a"];\noutput.text = "y";');
  const e = list.find((x) => x.code === "array-elem-mismatch")!;
  assert.ok(e);
  const en = translateError({ line: 1, column: 9, message: e.message, code: e.code as never, params: { got: "str", want: "int" } }, "en");
  assert.ok(en.includes("Inconsistent array element types"), en);
});
