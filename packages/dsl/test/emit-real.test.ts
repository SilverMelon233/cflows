import { test } from "node:test";
import assert from "node:assert/strict";

import { parseFlow } from "../src/parser.ts";
import { checkFlow } from "../src/checker.ts";
import { lowerFlow } from "../src/lower.ts";
import { emitFlow } from "../src/emit.ts";
import type { FlowContract } from "../../schema/src/field-types.ts";

/**
 * `emitFlow` 现在返回 `Result` —— 测试里绝大多数用例期望成功，
 * 失败时直接让断言失败（比每处 `if (r.isErr())` 干净）。
 */
function mustEmit(
  file: Parameters<typeof emitFlow>[0],
  options?: Parameters<typeof emitFlow>[1],
): string {
  const r = emitFlow(file, options);
  assert.ok(r.isOk(), r.isErr() ? r.error : "");
  return r.value;
}


/**
 * 真实 flow 里用到的语法 —— 每一条都踩过一次坑。
 *
 *   `enum("a","b")`   不是 `"a" | "b"`，生成错了就解析失败
 *   `[str]?`          可空数组，漏 `?` 会改变类型语义
 *   `returns={...}`   是**类型语法**，不是值表达式
 */

const CONTRACT: FlowContract = {
  input: { kind: "object", fields: { name: { kind: "str" } } },
  output: { text: { kind: "str" }, ok: { kind: "bool" } },
};

/** 走一遍完整链：parse → check → lower → emit → parse → check → lower。 */
function roundtrip(src: string): string {
  const p1 = parseFlow(src);
  assert.deepEqual(p1.errors.map((e) => e.message), [], "原源码应当能解析");
  const c1 = checkFlow(p1.file!, CONTRACT, "input");
  assert.deepEqual(c1.errors.map((e) => e.message), [], "原源码应当通过检查");
  const l1 = lowerFlow(p1.file!, { name: "t", checked: c1 });
  assert.deepEqual(l1.errors.map((e) => e.message), [], "原源码应当能 lower");

  const emitted = mustEmit(p1.file!);

  const p2 = parseFlow(emitted);
  assert.deepEqual(
    p2.errors.map((e) => `${e.line}:${e.column} ${e.message}`),
    [],
    `生成的源码应当能解析：\n${emitted.slice(0, 600)}`,
  );
  const c2 = checkFlow(p2.file!, CONTRACT, "input");
  assert.deepEqual(c2.errors.map((e) => e.message), [], "生成的源码应当通过检查");
  const l2 = lowerFlow(p2.file!, { name: "t", checked: c2 });
  assert.deepEqual(l2.errors.map((e) => e.message), [], "生成的源码应当能 lower");

  /*
   * 比较时**排除 `pos`** —— 生成的源码重排过，行列必然不同。
   * 其余一切（节点、类型、条件、模板）必须逐字相同。
   */
  const strip = (v: unknown): unknown => {
    if (Array.isArray(v)) return v.map(strip);
    if (v && typeof v === "object") {
      const o: Record<string, unknown> = {};
      for (const k of Object.keys(v as object).sort()) {
        if (k === "pos") continue;
        o[k] = strip((v as Record<string, unknown>)[k]);
      }
      return o;
    }
    return v;
  };

  assert.equal(
    JSON.stringify(strip(l2.flow!.nodes)),
    JSON.stringify(strip(l1.flow!.nodes)),
    `往返后 StoredFlow 应当等价（除 pos）：\n${emitted.slice(0, 600)}`,
  );
  return emitted;
}

test("真实语法：enum 类型用 enum(...) 形式", () => {
  const emitted = roundtrip(`
s0 = prompt \`s\`;
u0 = prompt \`u\`;
pl = llm.object(profile="p", system=s0, user=u0, returns={
    type: enum("a", "b"),
    tags: [enum("x", "y")],
});
output.text = prompt \`\${pl.type}\`;
`);
  assert.match(emitted, /enum\("a", "b"\)/, "enum 必须生成 enum(...)");
  assert.ok(!emitted.includes('"a" | "b"'), "不能生成 `|` 形式");
});

test("真实语法：可空容器类型 [str]? 的 ? 不能丢", () => {
  const emitted = roundtrip(`
s0 = prompt \`s\`;
u0 = prompt \`u\`;
pl = llm.object(profile="p", system=s0, user=u0, returns={
    list: [str]?,
    nested: {a: str}?,
    s: str?,
});
output.text = prompt \`\${pl.s}\`;
`);
  assert.match(emitted, /\[str\]\?/, "可空数组的 ? 必须保留");
});

test("真实语法：llm.object 的 returns 是类型语法不是表达式", () => {
  const emitted = roundtrip(`
s0 = prompt \`s\`;
u0 = prompt \`u\`;
pl = llm.object(profile="judge", system=s0, user=u0, returns={
    blocked: bool,
    reason: str,
    tiers: [{name: str, rule: str}]?,
});
output.ok = pl.blocked;
`);
  assert.match(emitted, /returns=\{[^}]*blocked: bool/);
});