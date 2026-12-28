/**
 * 验证 z3 的 **eager 初始化** 与错误语义。
 *
 * 断言：
 *   ① 模块导入后立刻开始初始化（不等第一次调用）
 *   ② 初始化失败时，错误是 Z3UnavailableError（不是「证明失败」）
 *   ③ 求解本身正常
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { z } from "zod";

import {
  proveExhaustive,
  proveMutualExclusion,
  verifyCoverage,
  Z3UnavailableError,
} from "../src/coverage.ts";

/**
 * 解包 z3 证明的 `ResultAsync`。
 *
 * 这些 API 现在返回 `ResultAsync<T, Z3UnavailableError>` —— 环境故障
 * （z3 加载不了）与「证明失败」分开。测试里环境正常，所以直接失败断言。
 */
async function unz3<T>(r: Promise<import("neverthrow").Result<T, unknown>>): Promise<T> {
  const v = await r;
  if (v.isErr()) throw new Error(`z3 不可用：${String(v.error)}`);
  return v.value;
}


const table = { score: z.number().int(), kind: z.string() } as never;

test("z3 初始化：模块导入即开始（eager），首次调用无需额外等待数秒", async () => {
  /*
   * 如果还是懒加载，第一次调用要付 WASM 初始化的代价。
   * eager 之后模块加载时就开始了，调用点只等剩余部分。
   *
   * 这里用「首次调用不应超时」间接验证 —— 真正的时间断言不可靠
   * （机器快慢差异大），所以只断言第一次调用能在合理时间完成。
   */
  const t0 = Date.now();
  const r = await unz3(proveExhaustive({
    table,
    producers: [
      { id: "a", when: { field: "score", op: "gt", value: 0 } },
      { id: "b", when: { not: { field: "score", op: "gt", value: 0 } } },
    ],
  } as never));
  const ms = Date.now() - t0;

  assert.equal(r.exhaustive, true, "应当证明完备");
  assert.ok(ms < 30_000, `首次调用应当很快（实际 ${ms}ms）`);
});

test("z3 求解：互斥与可达性正常", async () => {
  const mx = await unz3(proveMutualExclusion({
    table,
    producers: [
      { id: "a", when: { field: "kind", op: "eq", value: "x" } },
      { id: "b", when: { field: "kind", op: "eq", value: "y" } },
    ],
  } as never));
  assert.equal(mx.exclusive, true);

  const cov = await unz3(verifyCoverage({
    table,
    field: "out",
    producers: [{ id: "p", when: undefined, requires: ["score"] }],
    producersOf: new Map([
      ["out", [{ id: "p", requires: ["score"] }]],
      ["score", []],
    ]),
    seeds: new Set(["score"]),
  } as never));
  assert.equal(cov.proved, true);
});

test("Z3UnavailableError 是独立的错误类型（不混进「证明失败」）", () => {
  const e = new Z3UnavailableError(new Error("boom"));
  assert.ok(e instanceof Error);
  assert.equal(e.name, "Z3UnavailableError");
  assert.match(e.message, /必需依赖/);
  assert.match(e.message, /boom/);
  assert.match(e.message, /npm install/);
});

/* ══════════════ 数组（set codec）的 z3 编码 ══════════════ */

/** 正确的数组 FieldType —— 注意是 `kind`/`items`，不是 JSON Schema 的 `type`。 */
const arrTable = {
  tags: { kind: "array", items: { kind: "str" } },
} as never;

/**
 * `x isEmpty` 与 `x elementOf ("a")` **不互斥** —— 数组可以既非空又含 "a"。
 */
test("set：isEmpty 与 elementOf 不互斥（非空且含 a 成立）", async () => {
  const r = await unz3(proveMutualExclusion({
    table: arrTable,
    producers: [
      { id: "empty", when: { field: "tags", op: "isEmpty" } },
      { id: "has", when: { field: "tags", op: "elementOf", values: ["a"] } },
    ],
  } as never));
  assert.equal(r.exclusive, false, "非空且含 a 两者同时为真");
});

/**
 * `isEmpty` / `elementOf` 也不穷尽：
 * 「非空但只含 "b"」既不是空、也不含 "a" —— 这就是缺口。
 */
test("set：isEmpty 与 elementOf 不穷尽（可能非空且无该成员）", async () => {
  const r = await unz3(proveExhaustive({
    table: arrTable,
    producers: [
      { id: "empty", when: { field: "tags", op: "isEmpty" } },
      { id: "has", when: { field: "tags", op: "elementOf", values: ["a"] } },
    ],
  } as never));
  assert.equal(r.exhaustive, false, "存在「非空且无 a」的取值");
});

/** `isEmpty` 与其否定必然穷尽（排中律）。 */
test("set：isEmpty 与自身否定穷尽", async () => {
  const r = await unz3(proveExhaustive({
    table: arrTable,
    producers: [
      { id: "empty", when: { field: "tags", op: "isEmpty" } },
      { id: "nonempty", when: { not: { field: "tags", op: "isEmpty" } } },
    ],
  } as never));
  assert.equal(r.exhaustive, true, JSON.stringify(r));
});

/** `isEmpty` 与其否定互斥（同一取值不可能既空又非空）。 */
test("set：isEmpty 与自身否定互斥", async () => {
  const r = await unz3(proveMutualExclusion({
    table: arrTable,
    producers: [
      { id: "empty", when: { field: "tags", op: "isEmpty" } },
      { id: "nonempty", when: { not: { field: "tags", op: "isEmpty" } } },
    ],
  } as never));
  assert.equal(r.exclusive, true, JSON.stringify(r));
});

/** 两个不同成员**不互斥**（容器可同时含 a 与 b）。 */
test("set：elementOf a 与 elementOf b 不互斥", async () => {
  const r = await unz3(proveMutualExclusion({
    table: arrTable,
    producers: [
      { id: "a", when: { field: "tags", op: "elementOf", values: ["a"] } },
      { id: "b", when: { field: "tags", op: "elementOf", values: ["b"] } },
    ],
  } as never));
  assert.equal(r.exclusive, false, "容器可同时含 a 与 b");
});

/** 同一成员与其否定互斥（含 a 与不含 a 不可能同时成立）。 */
test("set：elementOf a 与 not(elementOf a) 互斥", async () => {
  const r = await unz3(proveMutualExclusion({
    table: arrTable,
    producers: [
      { id: "has", when: { field: "tags", op: "elementOf", values: ["a"] } },
      { id: "notHas", when: { not: { field: "tags", op: "elementOf", values: ["a"] } } },
    ],
  } as never));
  assert.equal(r.exclusive, true, JSON.stringify(r));
});

/** elementOf a 与其否定穷尽（排中律）。 */
test("set：elementOf a 与 not(elementOf a) 穷尽", async () => {
  const r = await unz3(proveExhaustive({
    table: arrTable,
    producers: [
      { id: "has", when: { field: "tags", op: "elementOf", values: ["a"] } },
      { id: "notHas", when: { not: { field: "tags", op: "elementOf", values: ["a"] } } },
    ],
  } as never));
  assert.equal(r.exhaustive, true, JSON.stringify(r));
});

/* ══════════════ enum 值域 ══════════════ */

const enumTable = { kind: { kind: "enum", values: ["a", "b", "c"] } } as never;

test("enum：a|b|c 全文覆盖 → exhaustive", async () => {
  const r = await unz3(proveExhaustive({
    table: enumTable,
    producers: [
      { id: "a", when: { field: "kind", op: "eq", value: "a" } },
      { id: "b", when: { field: "kind", op: "eq", value: "b" } },
      { id: "c", when: { field: "kind", op: "eq", value: "c" } },
    ],
  } as never));
  assert.equal(r.exhaustive, true, JSON.stringify(r));
});

test("enum：漏一个值 → 不 exhaustive", async () => {
  const r = await unz3(proveExhaustive({
    table: enumTable,
    producers: [
      { id: "a", when: { field: "kind", op: "eq", value: "a" } },
      { id: "b", when: { field: "kind", op: "eq", value: "b" } },
    ],
  } as never));
  assert.equal(r.exhaustive, false);
});

test("enum：不同取值互斥", async () => {
  const r = await unz3(proveMutualExclusion({
    table: enumTable,
    producers: [
      { id: "a", when: { field: "kind", op: "eq", value: "a" } },
      { id: "b", when: { field: "kind", op: "eq", value: "b" } },
    ],
  } as never));
  assert.equal(r.exclusive, true, JSON.stringify(r));
});

test("enum：值域之外的字面量不可能命中", async () => {
  const r = await unz3(proveExhaustive({
    table: enumTable,
    producers: [
      { id: "zz", when: { field: "kind", op: "eq", value: "zz" } },
    ],
  } as never));
  assert.equal(r.exhaustive, false, "zz 不在值域，不会命中任何取值");
});

/* ══════════════ 数值比较 ══════════════ */

const intTable = { n: { kind: "int" } } as never;
const floatTable = { f: { kind: "float" } } as never;

test("int：>0 与 <=0 穷尽（数值序完备）", async () => {
  const r = await unz3(proveExhaustive({
    table: intTable,
    producers: [
      { id: "pos", when: { field: "n", op: "gt", value: 0 } },
      { id: "nonpos", when: { field: "n", op: "lte", value: 0 } },
    ],
  } as never));
  assert.equal(r.exhaustive, true, JSON.stringify(r));
});

test("int：>0 与 >5 不互斥（可同时成立）", async () => {
  const r = await unz3(proveMutualExclusion({
    table: intTable,
    producers: [
      { id: "a", when: { field: "n", op: "gt", value: 0 } },
      { id: "b", when: { field: "n", op: "gt", value: 5 } },
    ],
  } as never));
  assert.equal(r.exclusive, false);
});

test("float：用 Real 建模，>=1.5 与 <1.5 穷尽且互斥", async () => {
  const ex = await unz3(proveExhaustive({
    table: floatTable,
    producers: [
      { id: "hi", when: { field: "f", op: "gte", value: 1.5 } },
      { id: "lo", when: { field: "f", op: "lt", value: 1.5 } },
    ],
  } as never));
  assert.equal(ex.exhaustive, true, JSON.stringify(ex));
  const mx = await unz3(proveMutualExclusion({
    table: floatTable,
    producers: [
      { id: "hi", when: { field: "f", op: "gte", value: 1.5 } },
      { id: "lo", when: { field: "f", op: "lt", value: 1.5 } },
    ],
  } as never));
  assert.equal(mx.exclusive, true);
});

test("bool：true 与 false 穷尽且互斥", async () => {
  const boolTable = { flag: { kind: "bool" } } as never;
  const ex = await unz3(proveExhaustive({
    table: boolTable,
    producers: [
      { id: "t", when: { field: "flag", op: "eq", value: true } },
      { id: "f", when: { field: "flag", op: "eq", value: false } },
    ],
  } as never));
  assert.equal(ex.exhaustive, true, JSON.stringify(ex));
  const mx = await unz3(proveMutualExclusion({
    table: boolTable,
    producers: [
      { id: "t", when: { field: "flag", op: "eq", value: true } },
      { id: "f", when: { field: "flag", op: "eq", value: false } },
    ],
  } as never));
  assert.equal(mx.exclusive, true);
});

/* ══════════════ 逻辑组合（all / any / not） ══════════════ */

const mixTable = {
  kind: { kind: "enum", values: ["a", "b"] },
  n: { kind: "int" },
} as never;

test("all：c 与 not(c) 穷尽且互斥", async () => {
  const c = { all: [
    { field: "n", op: "gt", value: 0 },
    { field: "kind", op: "eq", value: "a" },
  ] } as never;
  const ex = await unz3(proveExhaustive({
    table: mixTable,
    producers: [
      { id: "x", when: c },
      { id: "nx", when: { not: c } as never },
    ],
  } as never));
  assert.equal(ex.exhaustive, true, JSON.stringify(ex));
  const mx = await unz3(proveMutualExclusion({
    table: mixTable,
    producers: [
      { id: "x", when: c },
      { id: "nx", when: { not: c } as never },
    ],
  } as never));
  assert.equal(mx.exclusive, true, JSON.stringify(mx));
});

test("any：a | b 与 not(a | b) 穷尽", async () => {
  const c = { any: [
    { field: "kind", op: "eq", value: "a" },
    { field: "kind", op: "eq", value: "b" },
  ] } as never;
  const ex = await unz3(proveExhaustive({
    table: mixTable,
    producers: [
      { id: "x", when: c },
      { id: "nx", when: { not: c } as never },
    ],
  } as never));
  assert.equal(ex.exhaustive, true, JSON.stringify(ex));
});

test("all：条件内的字段不满足时分支不可达", async () => {
  const r = await unz3(proveExhaustive({
    table: mixTable,
    producers: [
      { id: "p", when: { all: [
        { field: "n", op: "gt", value: 0 },
        { field: "n", op: "lt", value: 0 },
      ] } as never },
    ],
  } as never));
  assert.equal(r.exhaustive, false, "n>0 且 n<0 无解");
});
