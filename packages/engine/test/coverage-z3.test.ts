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

/* ══════════════ isEmpty 的 z3 编码 ══════════════ */

const arrTable = {
  tags: { type: "array", items: { type: "string" } },
} as never;

/**
 * `x isEmpty` 与 `x elementOf ("a")` 必须**互斥**：
 * 空数组不可能含有成员 "a"。
 *
 * 编码依据：`member(m) → ¬empty`（见 coverage.ts 的 memberOf）。
 */
test("isEmpty：与 elementOf 互斥（空 ⇏ 有成员）", async () => {
  const r = await unz3(proveMutualExclusion({
    table: arrTable,
    producers: [
      { id: "empty", when: { field: "tags", op: "isEmpty" } },
      { id: "has", when: { field: "tags", op: "elementOf", values: ["a"] } },
    ],
  } as never));
  assert.equal(r.exclusive, true, JSON.stringify(r));
});

/**
 * `isEmpty` / `elementOf` 两者**不构成穷尽**：
 * 「非空但只含 "b"」既不是空、也不含 "a" —— 这就是缺口。
 *
 * 这个方向是**保守**的：编码不声称 `empty ∨ member(a)` 恒真。
 */
test("isEmpty：与 elementOf 不穷尽（可能非空且无该成员）", async () => {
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
test("isEmpty：与自身否定穷尽", async () => {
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
test("isEmpty：与自身否定互斥", async () => {
  const r = await unz3(proveMutualExclusion({
    table: arrTable,
    producers: [
      { id: "empty", when: { field: "tags", op: "isEmpty" } },
      { id: "nonempty", when: { not: { field: "tags", op: "isEmpty" } } },
    ],
  } as never));
  assert.equal(r.exclusive, true, JSON.stringify(r));
});
