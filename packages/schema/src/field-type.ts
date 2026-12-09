/**
 * `FieldType` 的 zod 校验器与双向转换（JSON Schema ↔ FieldType）。
 *
 * 纯结构、无副作用：不含 transform，也不挂 OpenAPI 元数据 ——
 * 那些属于调用方（想挂 `.openapi()` 的，自己在外面包一层）。
 */

import { z } from "zod";
import { withRefId } from "./zod-introspect.js";



/**
 * 可序列化的字段类型描述 —— cflows 类型系统的基石。
 *
 * 纯 JSON 形状（可存库、过 HTTP、进 trace）。zod 只作为它的校验器。
 *
 * **没有 any / unknown / 联合**：一旦允许，编译期「同字段类型必须相等」
 * 就失效（两个 unknown 永远相等）。
 */
export type FieldType =
  | { kind: "str"; nullish?: boolean; description?: string }
  | { kind: "int"; nullish?: boolean; description?: string }
  | { kind: "float"; nullish?: boolean; description?: string }
  | { kind: "bool"; nullish?: boolean; description?: string }
  | { kind: "enum"; values: readonly string[]; nullish?: boolean; description?: string }
  | { kind: "array"; items: FieldType; nullish?: boolean; description?: string }
  | {
      kind: "object";
      fields: Record<string, FieldType>;
      nullish?: boolean;
      description?: string;
    };

/**
 * 类型变量：一个「还不知道是什么」的槽。
 *
 * **只存在于推导过程中**，绝不进入最终类型表（`FieldType`）。推导结束时
 * 仍未绑定的变量会被报成「类型无法确定」。
 */
export interface TypeVar {
  readonly kind: "typevar";
  /** 变量 id，报错信息里显示成 `?n`。 */
  readonly id: number;
  /** 这个变量代表「某个 array 的元素类型」/「某个 object 的字段类型」等。 */
  readonly origin: string;
}

/**
 * **推导期类型**：`FieldType` 的递归版本，容器里可以装 `TypeVar`。
 *
 * ## 为什么要与 FieldType 分开
 *
 * 推导过程中，「空数组的元素类型」是一个待解变量：
 *
 *     x = [];          →  x : array<?1>
 *     y = x ++ [1];    →  要求 ?1 与 int 合一 → ?1 := int
 *
 * 所以 `array.items` / `object.fields` 里**临时**会装着 `TypeVar`。
 * 但存库/契约用的 `FieldType` 不该有 `typevar` 这个 kind —— 它是**最终**
 * 类型。若强行让 `FieldType` 容器接受 `TypeVar`，整个存储层（很多地方
 * 只认 FieldType）都会被污染出几十处类型错误。
 *
 * 所以单独定义 `DerivedType`：只在推导期（type-env / expr-type）使用，
 * 推导结束时 `TypeEnv.finalize` 把它收成 `FieldType | null`
 * （顶层变量 → null；结构里的变量若已绑定则递归收成具体类型）。
 */
export type DerivedType =
  | { kind: "str"; nullish?: boolean; description?: string }
  | { kind: "int"; nullish?: boolean; description?: string }
  | { kind: "float"; nullish?: boolean; description?: string }
  | { kind: "bool"; nullish?: boolean; description?: string }
  | { kind: "enum"; values: readonly string[]; nullish?: boolean; description?: string }
  | { kind: "array"; items: DerivedType; nullish?: boolean; description?: string }
  | {
      kind: "object";
      fields: Record<string, DerivedType>;
      nullish?: boolean;
      description?: string;
    }
  | TypeVar
  | FieldType;

/**
 * 把推导期类型**收窄**成最终 `FieldType`（无类型环境时用）。
 *
 * 语义：结构里只要还残留类型变量就返回 null（「类型未确定」）；否则**逐层
 * 重建**一个纯 `FieldType`。全程无 `as`——靠显式重建证明结构合法。
 *
 * 有 `TypeEnv` 时应优先用 `env.finalize()`（它会先解绑定再收窄）。
 */
export function narrowDerived(t: DerivedType): FieldType | null {
  switch (t.kind) {
    case "typevar":
      return null;
    case "str":
    case "int":
    case "float":
    case "bool":
      return { kind: t.kind, ...(t.nullish !== undefined ? { nullish: t.nullish } : {}), ...(t.description !== undefined ? { description: t.description } : {}) };
    case "enum":
      return { kind: "enum", values: t.values, ...(t.nullish !== undefined ? { nullish: t.nullish } : {}), ...(t.description !== undefined ? { description: t.description } : {}) };
    case "array": {
      const items = narrowDerived(t.items);
      if (!items) return null;
      return { kind: "array", items, ...(t.nullish !== undefined ? { nullish: t.nullish } : {}), ...(t.description !== undefined ? { description: t.description } : {}) };
    }
    case "object": {
      const fields: Record<string, FieldType> = {};
      for (const [k, v] of Object.entries(t.fields)) {
        const f = narrowDerived(v);
        if (!f) return null;
        fields[k] = f;
      }
      return { kind: "object", fields, ...(t.nullish !== undefined ? { nullish: t.nullish } : {}), ...(t.description !== undefined ? { description: t.description } : {}) };
    }
  }
}

const Base = {
  nullish: z.boolean().optional(),
  description: z.string().optional(),
};

/**
 * 字段类型的 zod schema。
 *
 * ## 为什么必须递归（`z.lazy`）
 *
 * `FieldType` 自己嵌自己：array 的 `items`、object 的 `fields`、map 的
 * `values` 都可以是任意 `FieldType`。嵌套深度不确定，只能延迟求值。
 *
 * ## 关于 OpenAPI 挂载
 *
 * 递归 schema 直接丢给 `zod-to-openapi` 会无限展开（每次访问 `z.lazy`
 * 都返回新实例，转换器认不出「这是同一个类型」），导致爆栈。
 *
 * 解法是给 schema 加 `refId`，让转换器生成 `$ref` 而不是内联展开。
 * 但那需要 `extendZodWithOpenApi(z)`（来自 `@hono/zod-openapi`）——
 * **那是调用方的事**，cflows 不绑定任何 HTTP/OpenAPI 框架。
 *
 * 所以这里返回**纯 schema**；需要挂载的调用方自己包一层再 `.openapi()`。
 */
export const FieldTypeSchema: z.ZodType<FieldType> = (() => {
  const base: z.ZodType<FieldType> = z.lazy(() =>
  z.discriminatedUnion("kind", [
    z.object({ kind: z.literal("str"), ...Base }),
    z.object({ kind: z.literal("int"), ...Base }),
    z.object({ kind: z.literal("float"), ...Base }),
    z.object({ kind: z.literal("bool"), ...Base }),
    z.object({
      kind: z.literal("enum"),
      values: z.array(z.string()).min(1),
      ...Base,
    }),
    z.object({
      kind: z.literal("array"),
      items: FieldTypeSchema,
      ...Base,
    }),
    z.object({
      kind: z.literal("object"),
      fields: z.record(z.string(), FieldTypeSchema),
      ...Base,
    }),
  ]),
  ) as z.ZodType<FieldType>;
  /*
   * 与 `CondSchema` 一致：调用方挂了 `extendZodWithOpenApi(z)` 就带 refId，
   * 避免 `zod-to-openapi` 无限展开递归 schema。
   */
  return withRefId(base, "FieldType");
})();

/**
 * FieldType → zod（校验用）。
 *
 * ## 为什么这里和 toZodPlain 是同一个实现
 *
 * 早先 `toZod` 末尾挂了一个 `.transform()` 把「键缺失」归一化成 null。
 * 那让 schema **无法用 JSON Schema 表示**（zod 只对纯结构 schema 出
 * `{"type":"string"}`，带 transform 的会降级成 `anyOf`）——于是
 * 「场景契约」和「策略」两条路径的可空类型看起来不一样，编译期
 * 报「类型不符」。
 *
 * 现在归一化搬到了 `normalizeMissing()`，由调用方在**校验之后**
 * 显式调用。schema 本身是纯结构，两条路径自然一致。
 */
export function toZod(t: FieldType): z.ZodType {
  return toZodPlain(t);
}

export function toZodPlain(t: FieldType): z.ZodType {
  const core = ((): z.ZodType => {
    switch (t.kind) {
      case "str":
        return z.string();
      case "int":
        return z.number().int();
      case "float":
        return z.number();
      case "bool":
        return z.boolean();
      case "enum":
        /*
         * `z.enum` 要求非空元组。enum FieldType 理论上可能为空（无取值），
         * 那时等价于「不可能的值」→ `z.never()`。
         */
        return t.values.length > 0
          ? z.enum([t.values[0]!, ...t.values.slice(1)])
          : z.never();
      case "array":
        return z.array(toZodPlain(t.items));
      case "object":
        return z.object(
          Object.fromEntries(Object.entries(t.fields).map(([k, v]) => [k, toZodPlain(v)])),
        );
      default:
        /* 不可达：FieldType 的 kind 已穷尽。留着让「加新 kind」立刻编译报错。 */
        return z.never();
    }
  })();

  /*
   * 顺序要紧：**先 nullish 再 describe**。
   *
   *   z.string().describe(d).nullish()   → anyOf: [{type:"string",...}, {type:"null"}]
   *   z.string().nullish().describe(d)   → type: ["string","null"]
   *
   * 前者把描述挂在 string 那一支上，于是可空类型被拆成 anyOf ——
   * 与场景契约（原生 `.nullish()`、无 describe）形状不同，编译期误判「类型不符」。
   */
  const base = t.nullish ? core.nullish() : core;
  return t.description ? base.describe(t.description) : base;
}

/**
 * 把「缺失」统一成 `null`，并补齐对象里的每个声明键。
 *
 * ## 为什么是独立函数（不再是 zod 的 transform）
 *
 * 「缺失即 null」是我们的**运行期语义**，不是类型的一部分。
 * 挂成 `.transform()` 会让 schema 失去纯结构表示能力（JSON Schema 里
 * 只能降级成 anyOf），从而让「同一类型」有两种写法。
 *
 * 所以归一化放在**校验之后**显式调用：schema 保持纯粹，语义由这里保证。
 */
export function normalizeMissing(v: unknown, t: FieldType): unknown {
  if (v === undefined) return t.nullish === true ? null : v;
  if (v === null) return null;

  switch (t.kind) {
    case "array":
      return Array.isArray(v) ? v.map((item) => normalizeMissing(item, t.items)) : v;

    case "object": {
      if (typeof v !== "object" || Array.isArray(v)) return v;
      const src = v as Record<string, unknown>;
      const out: Record<string, unknown> = {};
      for (const [k, ft] of Object.entries(t.fields)) out[k] = normalizeMissing(src[k], ft);
      return out;
    }

    default:
      return v;
  }
}

export function fromJsonSchema(schema: unknown): FieldType | null {
  if (!schema || typeof schema !== "object") return null;
  const s = schema as Record<string, unknown>;

  let nullish = false;
  let actual = s;
  const variants = (s["anyOf"] ?? s["oneOf"]) as unknown[] | undefined;
  if (Array.isArray(variants)) {
    const nonNull = variants.filter(
      (v) => !(v && typeof v === "object" && (v as Record<string, unknown>)["type"] === "null"),
    );
    if (nonNull.length === 1 && nonNull.length !== variants.length) {
      nullish = true;
      actual = nonNull[0] as Record<string, unknown>;
    } else if (nonNull.length !== 1) {
      return null;
    }
  }

  const rawType = actual["type"];
  let types: string[];
  if (Array.isArray(rawType)) {
    types = rawType.filter((t): t is string => typeof t === "string");
    if (types.includes("null")) {
      nullish = true;
      types = types.filter((t) => t !== "null");
    }
    if (types.length !== 1) return null;
  } else if (typeof rawType === "string") {
    types = [rawType];
  } else {
    const en = actual["enum"];
    if (Array.isArray(en) && en.length > 0) {
      const kinds = new Set(en.map((v) => typeof v));
      if (kinds.size === 1 && kinds.has("string")) {
        return {
          kind: "enum",
          values: en as string[],
          ...(nullish ? { nullish } : {}),
        };
      }
      return null;
    }
    return null;
  }

  const type = types[0]!;

  if (type === "string") {
    const en = actual["enum"];
    if (Array.isArray(en) && en.length > 0 && en.every((v) => typeof v === "string")) {
      return {
        kind: "enum",
        values: en as string[],
        ...(nullish ? { nullish } : {}),
      };
    }
    return { kind: "str", ...(nullish ? { nullish } : {}) };
  }
  if (type === "integer") return { kind: "int", ...(nullish ? { nullish } : {}) };
  if (type === "number") return { kind: "float", ...(nullish ? { nullish } : {}) };
  if (type === "boolean") return { kind: "bool", ...(nullish ? { nullish } : {}) };

  if (type === "array") {
    const items = fromJsonSchema(actual["items"]);
    if (!items) return null;
    return { kind: "array", items, ...(nullish ? { nullish } : {}) };
  }

  if (type === "object") {
    const props = (actual["properties"] ?? {}) as Record<string, unknown>;
    const keys = Object.keys(props);

    /*
     * 键不固定的对象（`additionalProperties`）→ **不支持**。
     *
     * 曾经把它映射成 `map` kind，但动态键让类型检查、覆盖证明、编辑器
     * 全都得开特例（`facts.601674.value` 这种路径编译期无法静态确定）。
     * 现在 map 整个删掉了：需要「一批键值」时用 `array<{id, ...}>`，
     * 键变成元素的普通字段，路径重新变成静态的。
     *
     * 返回 null 会让上层报「类型无法解析」—— 这是**故意的**：
     * 与其静默接受一个我们处理不了的形状，不如让人改成数组。
     */
    if (keys.length === 0 && actual["additionalProperties"] !== undefined) {
      return null;
    }

    const fields: Record<string, FieldType> = {};
    for (const [k, v] of Object.entries(props)) {
      const ft = fromJsonSchema(v);
      if (!ft) return null;
      fields[k] = ft;
    }
    return { kind: "object", fields, ...(nullish ? { nullish } : {}) };
  }

  return null;
}

export function describeType(t: FieldType): string {
  const base = ((): string => {
    switch (t.kind) {
      case "str":
        return "str";
      case "int":
        return "int";
      case "float":
        return "float";
      case "bool":
        return "bool";
      case "enum": {
        const max = 4;
        const shown = t.values.slice(0, max).join("|");
        return t.values.length > max ? `${shown}|…(${t.values.length})` : shown;
      }
      case "array":
        return `array<${describeType(t.items)}>`;
      case "object": {
          const inner = Object.entries(t.fields)
            .map(([k, v]) => `${k}: ${describeType(v)}`)
            .join(", ");
          return `{ ${inner} }`;
        }
      default:
        return "?";
    }
  })();

  const suffix = t.nullish ? " | null" : "";
  return base + suffix;
}

export function fieldTypesForEditor(): Array<{
  kind: FieldType["kind"];
  label: string;
  description: string;
  acceptsChildren: boolean;
}> {
  return [
    { kind: "str", label: "字符串", description: "文本", acceptsChildren: false },
    { kind: "int", label: "整数", description: "不带小数的数字", acceptsChildren: false },
    { kind: "float", label: "浮点", description: "可带小数（int 不接受 4.2）", acceptsChildren: false },
    { kind: "bool", label: "布尔", description: "true / false", acceptsChildren: false },
    { kind: "array", label: "数组", description: "元素类型统一。可嵌套 str/int/object", acceptsChildren: true },
    { kind: "object", label: "对象", description: "一组命名字段。可嵌套任意类型", acceptsChildren: true },
  ];
}

