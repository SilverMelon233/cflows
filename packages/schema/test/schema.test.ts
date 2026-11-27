/**
 * `@silvermelon233/cflows-schema` —— 类型系统测试。
 *
 * 只用中性数据（`score` / `kind` / `items`），不含任何业务词汇。
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { z } from "zod";

import {
  FieldTypeSchema,
  toZod,
  fromJsonSchema,
  normalizeMissing,
  describeType,
  type FieldType,
} from "../src/field-type.ts";
import {
  sameShape,
  ignoreNullishField,
  canonicalField,
  fieldKindName,
  typeAtPath,
  resolveInTable,
} from "../src/field-types.ts";
import { normalizeIndexPath, drillValue, resolveFieldRef } from "../src/field-path.ts";
import { TypeEnv, unify, isTypeVar } from "../src/type-env.ts";

/* ══════════════ FieldType ↔ JSON Schema ══════════════ */

test("FieldType：每种 kind 都能被 zod 校验", () => {
  const cases: FieldType[] = [
    { kind: "str" },
    { kind: "int" },
    { kind: "float" },
    { kind: "bool" },
    { kind: "enum", values: ["a", "b"] },
    { kind: "array", items: { kind: "int" } },
    { kind: "object", fields: { a: { kind: "str" } } },
    { kind: "str", nullish: true },
    { kind: "str", description: "说明" },
  ];
  for (const c of cases) {
    assert.ok(FieldTypeSchema.safeParse(c).success, `${JSON.stringify(c)} 应当合法`);
  }
});

test("FieldType → JSON Schema → FieldType 往返一致", () => {
  const cases: FieldType[] = [
    { kind: "str" },
    { kind: "int" },
    { kind: "bool" },
    { kind: "enum", values: ["x", "y"] },
    { kind: "array", items: { kind: "object", fields: { a: { kind: "int" } } } },
    { kind: "object", fields: { a: { kind: "str", nullish: true } } },
  ];
  for (const c of cases) {
    const js = z.toJSONSchema(toZod(c), { io: "output" });
    const back = fromJsonSchema(js);
    assert.ok(back, `${JSON.stringify(c)} 应当能转回来`);
    assert.equal(
      canonicalField(back!),
      canonicalField(c),
      `往返后应当一致：${JSON.stringify(c)} → ${JSON.stringify(back)}`,
    );
  }
});

test("fromJsonSchema：additionalProperties（动态键）拒绝，不静默接受", () => {
  /*
   * 动态键让路径无法静态确定（`m.anyKey.x`），类型检查/证明都要开特例。
   * cflows 不支持 —— 必须返回 null 让上层报错，而不是悄悄放过。
   */
  assert.equal(fromJsonSchema({ type: "object", additionalProperties: { type: "string" } }), null);
});

test("normalizeMissing：缺失补 null，对象补全声明键", () => {
  const t: FieldType = {
    kind: "object",
    fields: { a: { kind: "str", nullish: true }, b: { kind: "int" } },
  };
  assert.deepEqual(normalizeMissing({ a: undefined, b: 1 }, t), { a: null, b: 1 });
  /* 非可空字段缺失时保持 undefined（交给校验报错） */
  assert.deepEqual(normalizeMissing({ a: "x" }, t), { a: "x", b: undefined });
});

test("describeType：可读类型名", () => {
  assert.equal(describeType({ kind: "array", items: { kind: "int" } }), "array<int>");
  assert.equal(describeType({ kind: "str", nullish: true }), "str | null");
  assert.equal(
    describeType({ kind: "object", fields: { a: { kind: "int" }, b: { kind: "str" } } }),
    "{ a: int, b: str }",
  );
});

/* ══════════════ 类型比较 ══════════════ */

test("sameShape：忽略外层 nullish，但内层可空性是真实差异", () => {
  assert.equal(sameShape({ kind: "str" }, { kind: "str", nullish: true }), true);
  assert.equal(sameShape({ kind: "str" }, { kind: "int" }), false);
  assert.equal(
    sameShape(
      { kind: "object", fields: { a: { kind: "str" } } },
      { kind: "object", fields: { a: { kind: "str", nullish: true } } },
    ),
    false,
  );
});

test("ignoreNullishField：只去掉最外层", () => {
  const t: FieldType = { kind: "array", items: { kind: "str", nullish: true }, nullish: true };
  const stripped = ignoreNullishField(t);
  assert.equal(stripped.nullish, undefined);
  assert.equal((stripped as Extract<FieldType, { kind: "array" }>).items.nullish, true);
});

test("fieldKindName：可读且稳定", () => {
  assert.equal(fieldKindName({ kind: "array", items: { kind: "str" } }), "array<str>");
  assert.equal(fieldKindName({ kind: "enum", values: ["a", "b"] }), "enum(a|b)");
});

/* ══════════════ 路径解析 ══════════════ */

test("normalizeIndexPath：下标语法归一成点分", () => {
  assert.equal(normalizeIndexPath("a.b"), "a.b");
  assert.equal(normalizeIndexPath("items[0]"), "items.0");
  assert.equal(normalizeIndexPath("items[0].name"), "items.0.name");
  /* 切片不是「位置」，保持原样 */
  assert.equal(normalizeIndexPath("items[1:2]"), "items[1:2]");
});

test("resolveFieldRef：最长前缀匹配", () => {
  const exists = (k: string) => ["a", "a.b"].includes(k);
  assert.deepEqual(resolveFieldRef("a.b.c", exists), { key: "a.b", rest: ["c"] });
  assert.deepEqual(resolveFieldRef("a.b", exists), { key: "a.b", rest: [] });
  /* 找不到任何前缀 → 原样返回，交给调用方报错 */
  assert.deepEqual(resolveFieldRef("x.y", exists), { key: "x.y", rest: [] });
});

test("drillValue：沿路径取值，中途 null 返回 undefined", () => {
  assert.equal(drillValue({ a: { b: 1 } }, ["a", "b"]), 1);
  assert.equal(drillValue({ a: null }, ["a", "b"]), undefined);
  assert.equal(drillValue([1, 2], ["0"]), 1);
});

test("typeAtPath：穿过 array 之后强制可空", () => {
  const root: FieldType = {
    kind: "array",
    items: { kind: "object", fields: { name: { kind: "str" } } },
  };
  const t = typeAtPath(root, "0.name");
  assert.ok(t);
  assert.equal(t!.kind, "str");
  assert.equal(t!.nullish, true, "空数组时取不到，所以必须可空");
});

test("typeAtPath：不存在的路径返回 null", () => {
  const root: FieldType = { kind: "object", fields: { a: { kind: "int" } } };
  assert.equal(typeAtPath(root, "b"), null);
  assert.equal(typeAtPath(root, "a.b"), null);
});

test("resolveInTable：支持下标路径", () => {
  const table = new Map<string, FieldType>([
    ["ctx", { kind: "object", fields: { items: { kind: "array", items: { kind: "int" } } } }],
  ]);
  const t = resolveInTable(table, "ctx.items[0]");
  assert.ok(t);
  assert.equal(t!.kind, "int");
});

/* ══════════════ 合一（unification） ══════════════ */

const env = () => new TypeEnv();

test("unify：同种类标量通过，不同种类失败", () => {
  const e = env();
  assert.equal(unify({ kind: "str" }, { kind: "str" }, e.resolve).ok, true);
  assert.equal(unify({ kind: "str" }, { kind: "int" }, e.resolve).ok, false);
});

test("unify：可空性是 join —— 非空 + 可空 = 可空（不报错）", () => {
  const e = env();
  const r = unify({ kind: "str" }, { kind: "str", nullish: true }, e.resolve);
  assert.equal(r.ok, true);
  assert.equal((r as { type: FieldType }).type.nullish, true);
});

test("unify：array 递归合一元素", () => {
  const e = env();
  assert.equal(
    unify(
      { kind: "array", items: { kind: "int" } },
      { kind: "array", items: { kind: "int" } },
      e.resolve,
    ).ok,
    true,
  );
  assert.equal(
    unify(
      { kind: "array", items: { kind: "int" } },
      { kind: "array", items: { kind: "str" } },
      e.resolve,
    ).ok,
    false,
  );
});

test("unify：object 字段集合必须相同", () => {
  const e = env();
  const a: FieldType = { kind: "object", fields: { x: { kind: "int" } } };
  const same: FieldType = { kind: "object", fields: { x: { kind: "int" } } };
  const extra: FieldType = { kind: "object", fields: { x: { kind: "int" }, y: { kind: "str" } } };
  assert.equal(unify(a, same, e.resolve).ok, true);
  assert.equal(unify(a, extra, e.resolve).ok, false);
});

test("unify：enum 取值集合必须相同", () => {
  const e = env();
  assert.equal(
    unify({ kind: "enum", values: ["a", "b"] }, { kind: "enum", values: ["b", "a"] }, e.resolve).ok,
    true,
  );
  assert.equal(
    unify({ kind: "enum", values: ["a"] }, { kind: "enum", values: ["a", "b"] }, e.resolve).ok,
    false,
  );
});

/* ══════════════ 类型变量 ══════════════ */

test("TypeEnv：变量绑定后再合一同一类型通过，绑不同类型失败", () => {
  const e = env();
  const v = e.newVar("x");
  assert.equal(isTypeVar(v), true);
  assert.equal(e.bind(v, { kind: "int" }).ok, true);
  assert.equal(e.bind(v, { kind: "int" }).ok, true);
  assert.equal(e.bind(v, { kind: "str" }).ok, false);
});

test("TypeEnv：链式绑定 α := β, β := int → α 解出 int", () => {
  const e = env();
  const a = e.newVar("a");
  const b = e.newVar("b");
  assert.equal(e.bind(a, b).ok, true);
  assert.equal(e.bind(b, { kind: "int" }).ok, true);
  const t = e.resolve(a);
  assert.equal(isTypeVar(t), false);
  assert.equal((t as FieldType).kind, "int");
});

test("TypeEnv.finalize：顶层未绑定变量 → null；array<未绑定> 保留外层形状", () => {
  const e = env();
  const v = e.newVar("elem");
  assert.equal(e.finalize(v), null);
  const arr = e.finalize({ kind: "array", items: v as never });
  assert.ok(arr);
  assert.equal(arr!.kind, "array");
});

/* ══════════════ 字段登记与冲突 ══════════════ */

test("TypeEnv.declare：同字段同类型通过，不同类型报冲突（且只报一次）", () => {
  const e = env();
  assert.equal(e.declare("x", { kind: "int" }), null);
  assert.equal(e.declare("x", { kind: "int" }), null);
  assert.deepEqual(e.takeConflicts(), []);

  const c = e.declare("x", { kind: "str" });
  assert.ok(c, "应当报冲突");
  assert.equal(c!.field, "x");
  /* 同一字段只报一次 */
  assert.equal(e.declare("x", { kind: "bool" }), null);
  assert.equal(e.takeConflicts().length, 1);
});

test("TypeEnv.declare：可空性放宽不报冲突", () => {
  const e = env();
  e.declare("x", { kind: "str" });
  assert.equal(e.declare("x", { kind: "str", nullish: true }), null);
  assert.equal(e.get("x")!.nullish, true);
});

/* ══════════════ 不动点迭代 ══════════════ */

test("不动点：顺序无关 —— 后定义的类型也能推出", () => {
  const e = env();
  /*
   * 模拟 `y = x; x = 1;`：y 先跑时 x 还不存在，靠迭代在第二轮看到 x。
   */
  e.fixpoint(() => {
    const x = e.get("x");
    if (x) e.declare("y", { kind: x.kind });
    e.declare("x", { kind: "int" });
  });
  assert.equal(e.get("x")?.kind, "int");
  assert.equal(e.get("y")?.kind, "int");
});

test("不动点：链式依赖 a←b←c 逐轮收敛", () => {
  const e = env();
  const r = e.fixpoint(() => {
    const b = e.get("b");
    if (b) e.declare("a", b);
    const c = e.get("c");
    if (c) e.declare("b", c);
    e.declare("c", { kind: "int" });
  });
  assert.equal(r.converged, true);
  assert.ok(r.rounds >= 4, `链式依赖应多轮收敛，实际 ${r.rounds}`);
  assert.equal(e.get("a")?.kind, "int");
});

test("不动点：无变化时一轮即收敛", () => {
  const e = env();
  e.declare("x", { kind: "int" });
  const r = e.fixpoint(() => {
    e.declare("x", { kind: "int" });
  });
  assert.equal(r.converged, true);
  assert.equal(r.rounds, 1);
});

test("TypeEnv.typeAt：支持下标路径，穿过 array 变可空", () => {
  const e = env();
  e.declare("items", {
    kind: "array",
    items: { kind: "object", fields: { id: { kind: "str" } } },
  });
  const t = e.typeAt("items[0].id");
  assert.ok(t);
  assert.equal(t!.kind, "str");
  assert.equal(t!.nullish, true);
});
