/**
 * **数组高阶函数增强**（P0 + #2 + #3 + #4）：
 *
 *   P0  标量数组 + 元素别名 `it`（`filter(xs, it != "")`、`it.field`）
 *   #2  `last(x).field` 直接投影
 *   #3  `findIndex(arr, 条件) → int`
 *   #4  `slice(arr, start, end)` 支持动态下标
 *
 * 语法的核心诉求：让「标量数组」和「取字段」都能表达，不再被迫写 helper。
 */
import { test } from "node:test";
import assert from "node:assert/strict";

import { parsePackage } from "../src/package.ts";
import { checkResult } from "./_helpers.ts";
import { evalCode } from "../src/eval.ts";
import { defineFunction } from "@silvermelon233/cflows-engine";
import { z } from "zod";

/* 一个注册函数，输出 object 数组 —— 复刻 case.search 的形状。 */
defineFunction({
  name: "test.caseSearch",
  label: "s",
  description: "s",
  inputs: { query: z.string().nullish() },
  outputs: {
    cases: z.array(
      z.object({
        refId: z.string(),
        strategies: z.array(z.object({ strategy: z.string(), recommendAnswer: z.string() })),
      }),
    ),
  },
  impl: async () => ({ ok: true, value: { cases: [] } } as never),
});

const CONTRACT: any = {
  input: { kind: "object", fields: { tags: { kind: "array", items: { kind: "str" } } } },
  output: { text: { kind: "str" } },
};

const CASES_MAIN = 'cases = test.caseSearch(query="");\noutput.text = prompt.p;';

/** 编译一个「主文件 + prompt」的包，返回检查错误消息。 */
function check(main: string, prompt: string): string[] {
  const r = parsePackage({
    name: "reply",
    files: [
      { path: "reply.flow", content: main },
      { path: "prompts/p.prompt", content: prompt },
    ],
  } as any);
  const res: any = r.isOk() ? r.value : r.error.partial;
  if (!res.file) return res.errors.map((e: any) => e.message);
  return checkResult(res.file, CONTRACT, "input").errors.map((e) => e.message);
}

/** 对一段模板表达式求值（世界字段见 read）。 */
function evalExpr(code: string): unknown {
  const world: Record<string, unknown> = {
    "input.tags": ["a", "", "b", ""],
    cases: [
      { refId: "r1", strategies: [] },
      { refId: "r2", strategies: [] },
      { refId: "r3", strategies: [] },
    ],
  };
  return evalCode(code, {}, (p) => world[p]);
}

/* ══════════════ P0：标量数组 + it ══════════════ */

test("P0: filter 标量数组用 it（元素自身）", () => {
  assert.deepEqual(evalExpr('filter(input.tags, it != "")'), ["a", "b"]);
  assert.deepEqual(check("output.text = prompt.p;", '${join(filter(input.tags, it != ""), ",")}'), []);
});

test("P0: it.field 等价 .field（编译通过）", () => {
  assert.deepEqual(evalExpr("map(cases, it.refId)"), ["r1", "r2", "r3"]);
  assert.deepEqual(check(CASES_MAIN, '${join(map(cases, it.refId), ",")}'), []);
});

test("P0: 标量数组上用 .field 投影 → 报错（没有字段）", () => {
  const errs = check("output.text = prompt.p;", '${join(map(input.tags, .foo), ",")}');
  assert.ok(errs.some((e) => /没有字段可投影/.test(e)), `应报标量不可投影，实际：${JSON.stringify(errs)}`);
});

test("P0: object 数组上 it 引用不存在的字段 → 报错", () => {
  const errs = check(CASES_MAIN, '${join(map(cases, it.zzz), ",")}');
  assert.ok(
    errs.some((e) => /不存在的字段/.test(e)),
    `应报不存在字段，实际：${JSON.stringify(errs)}`,
  );
});

/* ══════════════ #2：last(x).field ══════════════ */

test("#2: last(x).field 直接投影字段", () => {
  assert.equal(evalExpr("last(cases).refId"), "r3");
  assert.deepEqual(check(CASES_MAIN, "${last(cases).refId}"), []);
});

/* ══════════════ #3：findIndex ══════════════ */

test("#3: findIndex 返回下标，找不到返回 -1", () => {
  assert.equal(evalExpr('findIndex(cases, it.refId == "r2")'), 1);
  assert.equal(evalExpr('findIndex(cases, it.refId == "zz")'), -1);
  assert.deepEqual(check(CASES_MAIN, '${findIndex(cases, it.refId == "r2")}'), []);
});

/* ══════════════ #4：slice 函数（动态下标） ══════════════ */

test("#4: slice(arr, start, end) 支持动态下标", () => {
  assert.deepEqual(evalExpr("map(slice(cases, 1, 3), .refId)"), ["r2", "r3"]);
  assert.deepEqual(check(CASES_MAIN, '${join(map(slice(cases, 1, 3), .refId), ",")}'), []);
});

test("#4: slice 用 findIndex 结果做动态下标（filterPlans 场景）", () => {
  const code = 'map(slice(cases, findIndex(cases, it.refId == "r2"), 3), .refId)';
  assert.deepEqual(evalExpr(code), ["r2", "r3"]);
});

test("#4: slice 负数下标与省略 end", () => {
  assert.deepEqual(evalExpr("map(slice(cases, -1), .refId)"), ["r3"]);
  assert.deepEqual(evalExpr("map(slice(cases, 0, -1), .refId)"), ["r1", "r2"]);
});

/* ══════════════ P2：标量数组 sort / unique / includes ══════════════ */

test("P2: sort 标量数组（升序、不原地改）", () => {
  assert.deepEqual(evalExpr("sort(input.tags)"), ["", "", "a", "b"]);
  assert.deepEqual(check("output.text = prompt.p;", '${join(sort(filter(input.tags, it != "")), ",")}'), []);
});

test("P2: unique 标量数组去重（保首现顺序）", () => {
  assert.deepEqual(evalExpr("unique(input.tags)"), ["a", "", "b"]);
  assert.deepEqual(check("output.text = prompt.p;", '${join(unique(input.tags), ",")}'), []);
});

test("P2: includes 标量数组成员判断", () => {
  assert.equal(evalExpr('includes(input.tags, "a")'), true);
  assert.equal(evalExpr('includes(input.tags, "z")'), false);
  assert.deepEqual(check("output.text = prompt.p;", '${includes(input.tags, "a")}'), []);
});

test("P2: sort/unique/includes 可组合", () => {
  assert.equal(evalExpr('join(unique(sort(filter(input.tags, it != ""))), ",")'), "a,b");
});

test("P2: sort 作用在 object 数组上 → 报错（提示用 sortBy）", () => {
  const errs = check(CASES_MAIN, '${join(sort(cases), ",")}');
  assert.ok(errs.some((e) => /sortBy/.test(e)), `应提示用 sortBy，实际：${JSON.stringify(errs)}`);
});


/* ══════════════ 综合：reply 场景四个 helper 的纯 promptfn 化 ══════════════ */

test("综合：reply 的 courseTypes/courseTotal/lastPlanEnd/filterPlans 全部纯表达式可编译", () => {
  const courseShape = {
    kind: "object",
    fields: {
      courseType1: { kind: "str" },
      courseType2: { kind: "str" },
      courseType3: { kind: "str" },
      currentTime: { kind: "str" },
      coursePlans: {
        kind: "array",
        items: {
          kind: "object",
          fields: {
            name: { kind: "str" },
            startTime: { kind: "str" },
            endTime: { kind: "str" },
          },
        },
      },
    },
  };
  const contract: any = {
    input: { kind: "object", fields: { course: courseShape } },
    output: { text: { kind: "str" } },
  };
  /* 四个 helper 的纯公式（见 cflows_builtin_requests.md） */
  const prompt = [
    /* courseTypes：标量数组过滤 + join（P0） */
    '${join(filter([input.course.courseType1, input.course.courseType2, input.course.courseType3], it != ""), ",")}',
    /* courseTotal：len */
    "${len(input.course.coursePlans)}",
    /* courseRemaining：filter + len */
    '${len(filter(input.course.coursePlans, .startTime != "" && .startTime >= input.course.currentTime))}',
    /* lastPlanEnd：sortBy + last().field（#2） */
    '${last(sortBy(filter(input.course.coursePlans, .endTime != ""), .endTime)).endTime}',
    /* filterPlans：findIndex（#3）+ slice 动态下标（#4） */
    '${join(map(slice(input.course.coursePlans, findIndex(input.course.coursePlans, .startTime >= input.course.currentTime), 6), .name), ",")}',
  ].join("|");

  const r = parsePackage({
    name: "reply",
    files: [
      { path: "reply.flow", content: "output.text = prompt.p;" },
      { path: "prompts/p.prompt", content: prompt },
    ],
  } as any);
  const res: any = r.isOk() ? r.value : r.error.partial;
  assert.ok(res.file, `应解析成功：${JSON.stringify(res.errors)}`);
  const errs = checkResult(res.file, contract, "input").errors.map((e) => e.message);
  assert.deepEqual(errs, [], `四个 helper 的纯表达式应全部通过，实际：${JSON.stringify(errs)}`);
});

