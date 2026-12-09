import { z } from "zod";
import { zodDef } from "./zod-introspect.js";
import { safeJsonSchema } from "./json-schema.js";

/**
 * 把 zod schema 规范化成可比字符串。
 *
 * 只做三件事：转 JSON Schema、去掉纯展示字段、键排序。
 *
 * 不做「形状归一化」—— 那类差异应该从源头消除（例如 `toZod` 不再挂
 * transform，两条路径产出一致的 `type: ["X","null"]`），而不是在比较
 * 函数里打补丁。
 */
export function canonical(schema: z.ZodType): string {
  const r = safeJsonSchema(schema);
  if (r.isErr()) {
    return schema.toString();
  }
  return stableStringify(strip(r.value));
}

export function strip(v: unknown): unknown {
  if (Array.isArray(v)) return v.map(strip);
  if (v && typeof v === "object") {
    const src = v as Record<string, unknown>;
    const out: Record<string, unknown> = {};
    for (const [k, val] of Object.entries(src)) {
      /* description / title 是注释；default 不改变类型（门口已填好），都不参与比较 */
      if (k === "description" || k === "title" || k === "$schema") continue;
      if (k === "required" && Array.isArray(val)) {
        out[k] = [...val].map((x) => String(x)).sort();
        continue;
      }
      out[k] = strip(val);
    }

    /*
     * 归一化「键不固定的对象」的两种写法。
     *
     * 同一个 `z.record(K, V)`，经不同路径转出来形状不同：
     *
     *   场景契约（zod 直出）  { type:"object", propertyNames:…, additionalProperties:V }
     *   策略（FieldType→zod） { type:"object", properties:{}, additionalProperties:V }
     *
     * 语义完全一样，但键不同会导致误判「类型不符」。这里统一成前者：
     * 去掉空的 properties，补一个 propertyNames。
     */
    /*
     * 带 `default` 的属性在 zod 的 input 侧是**可选**的（门口已经填好），
     * 而 FieldType 不保留 default —— 于是 required 列表会不一致。
     *
     * 必须在 strip 子层之前判断：一旦递归下去，default 就没了。
     */
    const rawProps = src["properties"] as Record<string, unknown> | undefined;
    if (rawProps && Array.isArray(out["required"])) {
      const optional = Object.entries(rawProps)
        .filter(([, val]) => val && typeof val === "object" && "default" in (val as object))
        .map(([k]) => k);
      if (optional.length > 0) {
        const req = (out["required"] as string[]).filter((k) => !optional.includes(k));
        if (req.length > 0) out["required"] = req;
        else delete out["required"];
      }
    }

    if (
      out["type"] === "object" &&
      out["additionalProperties"] !== undefined &&
      typeof out["properties"] === "object" &&
      Object.keys((out["properties"] ?? {}) as object).length === 0
    ) {
      delete out["properties"];
      out["propertyNames"] ??= { type: "string" };
    }

    return out;
  }
  return v;
}

export function stableStringify(v: unknown): string {
  if (Array.isArray(v)) return `[${v.map(stableStringify).join(",")}]`;
  if (v && typeof v === "object") {
    const keys = Object.keys(v).sort();
    return `{${keys.map((k) => `${JSON.stringify(k)}:${stableStringify((v as Record<string, unknown>)[k])}`).join(",")}}`;
  }
  return JSON.stringify(v) ?? "null";
}

/**
 * 剥掉最外层的 null/optional 包装，用于「可空 vs 非空」的宽容比对。
 *
 * 只剥最外层：`string | null` 与 `string` 视为同形。
 * 内部字段的可空性仍会区分 —— 那是真实的结构差异，不该放过。
 */
export function ignoreNullish(schema: z.ZodType): z.ZodType {
  const inner = zodDef(schema)?.innerType;
  const safeParse = (schema as { safeParse?: (v: unknown) => { success: boolean } }).safeParse;
  if (inner && safeParse?.(null).success) {
    return ignoreNullish(inner as z.ZodType);
  }
  return schema;
}
