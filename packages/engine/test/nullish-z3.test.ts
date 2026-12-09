/**
 * **可空标量的 null 在 z3 里的建模**（本轮根修复的回归防护）。
 *
 * 之前 bool?/int?/float? 的 null 完全没建模：`x == null` 编成恒假、
 * `nonNull` 被忽略 → 覆盖证明会**假通过**。修复后：
 *   - `x == null` → isNull；`x != null` → ¬isNull
 *   - 其它比较包 ¬isNull（null 时恒假，与运行期一致）
 *   - `x!`（nonNull）语义由上面覆盖
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { parseFlow, checkResult, lowerResult } from "../../dsl/test/_helpers.ts";
import { verifyStoredFlowForPublish } from "../src/verify.ts";
import { templateFieldRefs, templateLocalNames } from "../../dsl/src/template-refs.ts";
import { evalValue } from "../../dsl/src/eval.ts";

const opts = (C: unknown) => ({
  contract: C,
  templateRefs: (t: string) => ({ fields: templateFieldRefs(t), locals: templateLocalNames(t) }),
  compileExpr: (ast: any) => (read: (f: string) => unknown) => evalValue(ast, {}, read),
});

async function prove(C: unknown, src: string) {
  const p = parseFlow(src);
  assert.ok(p.isOk(), "parse");
  const c = checkResult(p.value, C as never, "input");
  assert.deepEqual(c.errors.map((e) => e.message), [], "check");
  const l = lowerResult(p.value, { name: "t", checked: c });
  return verifyStoredFlowForPublish(l.flow!, opts(C) as never);
}

const BOOL_NULL = { input: { kind: "object", fields: { bt: { kind: "bool", nullish: true } } }, output: { ok: { kind: "bool" } } };
const INT_NULL = { input: { kind: "object", fields: { n: { kind: "int", nullish: true } } }, output: { ok: { kind: "bool" } } };

test("z3：bool? 的 bt! / !bt! 二分支 NOT exhaustive（null 是 gap）", async () => {
  const r = await prove(BOOL_NULL, "if input.bt!: output.ok = true;\nif !input.bt!: output.ok = false;\n");
  assert.ok(r.isErr(), "null 情形未覆盖，应当拒绝（不再假通过）");
});

test("z3：bool? 的 ==null / !=null 二分支穷尽 → PROVED", async () => {
  const r = await prove(BOOL_NULL, "if input.bt == null: output.ok = true;\nif input.bt != null: output.ok = false;\n");
  assert.ok(r.isOk(), r.isErr() ? JSON.stringify(r.error) : "");
});

test("z3：bool? 的 null/true/false 三分支穷尽 → PROVED", async () => {
  const r = await prove(
    BOOL_NULL,
    "if input.bt == null: output.ok = true;\nif input.bt!: output.ok = false;\nif !input.bt!: output.ok = true;\n",
  );
  assert.ok(r.isOk(), r.isErr() ? JSON.stringify(r.error) : "");
});

test("z3：int? 的 null / n!>0 / n!<=0 三分支穷尽 → PROVED", async () => {
  const r = await prove(
    INT_NULL,
    "if input.n == null: output.ok = true;\nif input.n! > 0: output.ok = false;\nif input.n! <= 0: output.ok = true;\n",
  );
  assert.ok(r.isOk(), r.isErr() ? JSON.stringify(r.error) : "");
});
