/**
 * 把 zod schema 转成**可序列化的类型描述**，给前端展示用。
 *
 * ## 为什么不直接给 JSON Schema
 *
 * 前端要显示的是「这个参数要什么」这种人话，而不是 `{"$schema":...}`。
 * 而且编辑器还要据此做「类型是否匹配」的提示 —— 需要一个**归一化后**
 * 的类型表示（`toZod` 与 `fromJsonSchema` 之间来回转会丢信息）。
 *
 * 这里复用项目已有的 `FieldType`（和 flow 定义里的字段类型同构），
 * 前端已经有一套渲染它的组件。
 */

import { z } from "zod";

import { safeJsonSchema } from "./json-schema.js";
import { fromJsonSchema, type FieldType } from "./field-type.js";

/**
 * zod → FieldType。
 *
 * 转不出来时返回 `null`（含联合类型等 FieldType 表达不了的形状）。
 * 调用方应当把 null 显示成「任意类型」而不是报错 —— 这是**展示**用途，
 * 不是校验。
 */
export function zodToFieldType(schema: z.ZodType): FieldType | null {
  const js = safeJsonSchema(schema);
  if (js.isErr()) return null;
  return fromJsonSchema(js.value as unknown);
}

/**
 * 描述一个 zod schema 的「可读形状」，用于前端展示。
 *
 * 比 FieldType 多两样东西：
 *   - `loose`：是不是 any / unknown（接受任何值）
 *   - `label`：一句话说明（`string | null` 这种）
 */
export interface TypeDoc {
  /** 归一化类型；null = 无法用 FieldType 表达。 */
  readonly type: FieldType | null;
  /** 是否是「接受任何值」（z.any / z.unknown，或可空包装后的二者）。 */
  readonly loose: boolean;
  /** 人话描述，如 "string | null"。 */
  readonly label: string;
}

/** zod 的 def.type（`string` / `number` / `any` …），用于判断宽松类型。 */
function defType(schema: z.ZodType): string | undefined {
  return (schema as unknown as { _zod?: { def?: { type?: string; innerType?: unknown } } })._zod
    ?.def?.type;
}

/** 剥掉 optional / nullable / default 外壳后的内层 schema。 */
function unwrap(schema: z.ZodType): z.ZodType {
  let cur: unknown = schema;
  for (let i = 0; i < 5; i++) {
    const d = (cur as { _zod?: { def?: { type?: string; innerType?: unknown } } })._zod?.def;
    const t = d?.type;
    if ((t === "optional" || t === "nullable" || t === "default") && d?.innerType) {
      cur = d.innerType;
      continue;
    }
    break;
  }
  return cur as z.ZodType;
}

export function describeZodType(schema: z.ZodType): TypeDoc {
  const inner = unwrap(schema);
  const innerType = defType(inner);
  const loose = innerType === "any" || innerType === "unknown";

  const type = zodToFieldType(schema);

  /* 人话描述：优先用 FieldType 的渲染，转不出来就退回 zod 的类型名 */
  const label = type
    ? fieldTypeLabel(type)
    : loose
      ? "任意值"
      : (innerType ?? "未知类型");

  return { type, loose, label };
}

/** FieldType → 一句人话（`string | null` / `array<string>` / `object{...}`）。 */
export function fieldTypeLabel(t: FieldType): string {
  const nullish = t.nullish ? " | null" : "";

  switch (t.kind) {
    case "str":
      return `string${nullish}`;
    case "int":
      return `integer${nullish}`;
    case "float":
      return `number${nullish}`;
    case "bool":
      return `boolean${nullish}`;
    case "enum":
      return `${t.values.join(" | ")}${nullish}`;
    case "array":
      return `array<${fieldTypeLabel(t.items)}>${nullish}`;
    case "object": {
      const keys = Object.keys(t.fields);
      if (keys.length === 0) return `object${nullish}`;
      if (keys.length > 4) return `object{${keys.slice(0, 4).join(", ")}, …}${nullish}`;
      return `object{${keys.join(", ")}}${nullish}`;
    }
  }
}
