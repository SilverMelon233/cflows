/**
 * `lower.ts` 的**纯辅助函数**（从 `lower.ts` 抽出）。
 *
 * 这些函数都不依赖 `Lowerer` 实例状态，只做 AST / 类型上的纯计算：
 * 算子反转、条件合并、从 `llm.*` 实参取槽位、字面量归一、类型表达式转换…
 *
 * 抽成独立模块是为了让 `lower.ts` 只保留「降级器类本身 + 入口」。
 */

import type { FieldType } from "@silvermelon233/cflows-schema";
import type { Cond } from "@silvermelon233/cflows-schema";
import type { CondExpr, Expr, TypeExpr } from "./ast.js";

/** `literalOf` 遇到非字面量时的哨兵。 */
export const UNSUPPORTED = Symbol("unsupported");

/** 比较符左右对调时算子要反转。 */
export function flipOp(op: "eq" | "ne" | "gt" | "gte" | "lt" | "lte"): "eq" | "ne" | "gt" | "gte" | "lt" | "lte" {
  switch (op) {
    case "gt": return "lt";
    case "gte": return "lte";
    case "lt": return "gt";
    case "lte": return "gte";
    default: return op;
  }
}

/** 合并外层条件与本层条件。 */
export function combine(outer: Cond | undefined, inner: Cond): Cond {
  if (!outer) return inner;
  return { all: [outer, inner] };
}

/** 调用的某个参数取字段引用。 */
export function argField(v: Extract<Expr, { kind: "call" }>, name: string): string {
  const a = v.args.find((x) => x.name === name);
  return a ? fieldOfExpr(a.value) ?? "" : "";
}

/** 调用的某个参数取字符串字面量。 */
export function argString(v: Extract<Expr, { kind: "call" }>, name: string): string | undefined {
  const a = v.args.find((x) => x.name === name);
  return a && a.value.kind === "string" ? a.value.value : undefined;
}

/** 调用的某个参数取数字字面量。 */
export function argNumber(v: Extract<Expr, { kind: "call" }>, name: string): number | undefined {
  const a = v.args.find((x) => x.name === name);
  return a && a.value.kind === "number" ? a.value.value : undefined;
}

/** 调用的某个参数取数字数组字面量（`backoffMs=[1000, 2000]`）。 */
export function argNumberArray(
  v: Extract<Expr, { kind: "call" }>,
  name: string,
): number[] | undefined {
  const a = v.args.find((x) => x.name === name);
  if (!a || a.value.kind !== "array") return undefined;
  const out: number[] = [];
  for (const it of a.value.items) {
    if (it.kind !== "number") return undefined;
    out.push(it.value);
  }
  return out;
}

/**
 * 从 `llm.*(...)` 的实参里取出**模型/重试槽位**。
 *
 * ## 为什么单独一个函数
 *
 * `llm.text` 与 `llm.object` 都要这套参数（`model` / `fallbackModel` /
 * `maxAttempts` / `backoffMs`），抽出来避免两处各写一遍、日后只改一处。
 *
 * 全部可选：不填时引擎用 profile 的默认值（见 `LlmSlotsSchema` 的文档表）。
 */
export function llmSlots(
  v: Extract<Expr, { kind: "call" }>,
  defaultProfile: string,
): {
  profile: string;
  model?: string;
  fallbackModel?: string;
  maxAttempts?: number;
  backoffMs?: number[];
} {
  const model = argString(v, "model");
  const fallbackModel = argString(v, "fallbackModel");
  const maxAttempts = argNumber(v, "maxAttempts");
  const backoffMs = argNumberArray(v, "backoffMs");

  return {
    profile: argString(v, "profile") ?? defaultProfile,
    ...(model !== undefined ? { model } : {}),
    ...(fallbackModel !== undefined ? { fallbackModel } : {}),
    ...(maxAttempts !== undefined ? { maxAttempts } : {}),
    ...(backoffMs !== undefined ? { backoffMs } : {}),
  };
}

export function fieldOfExpr(e: Expr): string | null {
  return e.kind === "field" ? e.path : null;
}

/** 字面量表达式 → 引擎能存的值。 */
export function literalOf(e: Expr | CondExpr): unknown | typeof UNSUPPORTED {
  switch (e.kind) {
    case "string": return e.value;
    case "number": return e.value;
    case "bool": return e.value;
    case "null": return null;
    case "array": {
      const out: unknown[] = [];
      for (const it of e.items) {
        const v = literalOf(it);
        if (v === UNSUPPORTED) return UNSUPPORTED;
        out.push(v);
      }
      return out;
    }
    case "object": {
      const out: Record<string, unknown> = {};
      for (const f of e.fields) {
        const v = literalOf(f.value);
        if (v === UNSUPPORTED) return UNSUPPORTED;
        out[f.key] = v;
      }
      return out;
    }
    default: return UNSUPPORTED;
  }
}

/** 条件里的操作数字面量。 */
export function literalValueOf(e: Expr | CondExpr): string | number | boolean | null {
  const v = literalOf(e);
  if (v === UNSUPPORTED) return null;
  if (typeof v === "string" || typeof v === "number" || typeof v === "boolean" || v === null) {
    return v;
  }
  return null;
}

/** `TypeExpr`（object）→ outputSchema 的字段表。 */
export function typeExprToRecord(t: TypeExpr): Record<string, FieldType> {
  if (t.kind !== "object") return {};
  return t.fields;
}

export function lastSeg(p: string): string {
  const parts = p.split(".");
  return parts[parts.length - 1] ?? p;
}

/**
 * `elementOf` 右侧是不是字面量元组。
 *
 * `right` 的类型是 `readonly Expr[] | FieldRef`，而 `Array.isArray` 只把
 * `any[]` 收窄，对 `readonly T[]` 不收窄 —— 所以自己写一个。
 */
export function isTuple(r: readonly Expr[] | { readonly path: string }): r is readonly Expr[] {
  return Array.isArray(r);
}
