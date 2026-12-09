/**
 * **数组高阶函数在模板里**（for 容器 / 插值）的类型推导与检查。
 *
 * 回归：数组函数住在 dsl（不在 helper registry），模板检查曾把
 * `filter(...)` 报成「未知函数或 helper」，导致 for 容器推不出类型 →
 * 「for 的容器无法解析」。这里是那条链路的防护。
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { parseFlow, checkFlow } from "./_helpers.ts";

const CONTRACT = {
  input: {
    kind: "object" as const,
    fields: {
      msgs: {
        kind: "array" as const,
        items: { kind: "object" as const, fields: { answer: { kind: "str" as const } } },
      },
    },
  },
  output: { text: { kind: "str" as const } },
};

function errs(src: string): string[] {
  const p = parseFlow(src);
  if (!p.file) return p.errors.map((e) => e.message);
  return checkFlow(p.file, CONTRACT as never, "input").errors.map((e) => e.message);
}

test("模板 for：filter 作为容器 → 通过", () => {
  assert.deepEqual(
    errs('p = prompt `${for m in filter(input.msgs, .answer != "")}${m.answer}${endfor}`;\noutput.text = p;'),
    [],
  );
});

test("模板 for：sortBy 作为容器 → 通过", () => {
  assert.deepEqual(
    errs("p = prompt `${for m in sortBy(input.msgs, .answer)}${m.answer}${endfor}`;\noutput.text = p;"),
    [],
  );
});

test("模板 for：map 作为容器 → 通过（元素是 str）", () => {
  assert.deepEqual(
    errs("p = prompt `${for x in map(input.msgs, .answer)}${x}${endfor}`;\noutput.text = p;"),
    [],
  );
});

test("模板 for：count（返回 int）不能当容器 → 报错", () => {
  const e = errs('p = prompt `${for x in count(input.msgs, .answer != "")}${x}${endfor}`;\noutput.text = p;');
  assert.ok(e.some((m) => /for 只能遍历数组/.test(m)), e.join("|"));
});

test("模板插值：数组函数不报未知函数", () => {
  /* 单独插值一个数组非法（会渲染成 [object Object]），但不应报「未知函数」 */
  const e = errs('p = prompt `${map(input.msgs, .answer)}`;\noutput.text = p;');
  assert.ok(!e.some((m) => /未知函数或 helper/.test(m)), e.join("|"));
});
