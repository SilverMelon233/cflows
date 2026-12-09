/**
 * 模板里**局部变量（for 绑定）的类型下钻** + `if` 条件里的局部变量。
 *
 * 两个真实缺口（本文件防护）：
 *   ① template-check 的 typeOfField 用 name 而非 raw → item.strategies 推不出
 *   ② `${if ...}` 条件检查时 env 丢失 → for 内的 if 看不到 item
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { parseFlow, checkFlow } from "./_helpers.ts";

const CONTRACT = {
  input: {
    kind: "object" as const,
    fields: {
      cases: {
        kind: "array" as const,
        items: {
          kind: "object" as const,
          fields: {
            strategies: {
              kind: "array" as const,
              items: { kind: "object" as const, fields: { recommendAnswer: { kind: "str" as const } } },
            },
          },
        },
      },
    },
  },
  output: { text: { kind: "str" as const } },
};

function errs(src: string): string[] {
  const p = parseFlow(src);
  if (!p.isOk()) return p.error.diagnostics.map((e) => e.message);
  const c = checkFlow(p.value, CONTRACT as never, "input");
  return (c.isOk() ? c.value.errors : c.error.diagnostics).map((e) => e.message);
}

const T = "`";

test("模板：for 变量 .strategies 作为内层 filter 容器（raw 下钻）", () => {
  assert.deepEqual(
    errs(
      "p = prompt " + T + '${for item in input.cases}${for st in filter(item.strategies, .recommendAnswer != "")}${st.recommendAnswer}${endfor}${endfor}' + T + ";\noutput.text = p;",
    ),
    [],
  );
});

test("模板：for 变量 .strategies 作为内层 sortBy 容器", () => {
  assert.deepEqual(
    errs(
      "p = prompt " + T + "${for item in input.cases}${for st in sortBy(item.strategies, .recommendAnswer)}${st.recommendAnswer}${endfor}${endfor}" + T + ";\noutput.text = p;",
    ),
    [],
  );
});

test("模板：for 内 if 里用 for 变量的字段（env 传递）", () => {
  assert.deepEqual(
    errs(
      "p = prompt " + T + '${for item in input.cases}${if count(item.strategies, .recommendAnswer != "") > 0}Y${endif}${endfor}' + T + ";\noutput.text = p;",
    ),
    [],
  );
});

test("模板：for 内 if 里嵌套 filter 计数", () => {
  assert.deepEqual(
    errs(
      "p = prompt " + T + '${for item in input.cases}${if count(filter(item.strategies, .recommendAnswer != ""), .recommendAnswer != "") > 0}Y${endif}${endfor}' + T + ";\noutput.text = p;",
    ),
    [],
  );
});
