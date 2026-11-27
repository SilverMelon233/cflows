import { err, ok, type Result } from "neverthrow";
import { z } from "zod";

export interface JsonSchemaError {
  readonly message: string;
}

export function safeJsonSchema(
  schema: z.ZodType,
  io: "input" | "output" = "input",
): Result<Record<string, unknown>, JsonSchemaError> {
  try {
    const json = z.toJSONSchema(schema as never, { io });
    return ok(json as Record<string, unknown>);
  } catch (e) {
    return err({ message: e instanceof Error ? e.message : String(e) });
  }
}

export function jsonSchemaTypeName(schema: z.ZodType, fallback = "未知类型"): string {
  const r = safeJsonSchema(schema);
  if (r.isErr()) return fallback;
  const t = r.value["type"];
  if (Array.isArray(t)) return t.join(" | ");
  return typeof t === "string" ? t : fallback;
}

/**
 * 判断一个 JSON Schema 是否**可以安全地传给**另一个（子类型关系）。
 *
 * ## 为什么需要
 *
 * 编译期的「同字段类型必须完全相等」用的是 `canonical`（精确字符串相等），
 * 那是字段之间的约束。但 **helper 参数**是另一种关系：
 *
 *   helper 声明 `z.record(z.string(), z.unknown())`（任意字典）
 *   字段实际是 `{600713: {title,value,...}}`（键固定但值更具体）
 *
 * 后者传进前者是**安全的** —— 任何字典都能当字典用。用精确相等会把这种
 * 合法情况判成错误。
 *
 * ## 规则（够用即止）
 *
 * - 相同 `type` 视为兼容，再递归比较（object 比 properties、array 比 items）
 * - `object` 目标允许 `additionalProperties`：源只要有 properties 或
 *   additionalProperties 就兼容（值类型不做深比较 —— 上界是 unknown）
 * - 目标 `anyOf`：源的任意一支兼容即可
 * - 源 `anyOf`：**所有**分支都要兼容（联合的每个可能都得能传进去）
 * - 目标类型是 `{}`（空 schema，等于任意）时一律兼容
 */
export function jsonSchemaAccepts(sup: unknown, sub: unknown): boolean {
  if (!sup || typeof sup !== "object") return true; /* 上界空 → 接受一切 */
  if (!sub || typeof sub !== "object") return false;

  const S = sup as Record<string, unknown>;
  const T = sub as Record<string, unknown>;

  /* 上界是 anyOf / oneOf：任意一支接受即可 */
  const supAny = (S["anyOf"] ?? S["oneOf"]) as unknown[] | undefined;
  if (Array.isArray(supAny)) {
    return supAny.some((x) => jsonSchemaAccepts(x, sub));
  }

  /* 下界是 anyOf：每一支都要被接受 */
  const subAny = (T["anyOf"] ?? T["oneOf"]) as unknown[] | undefined;
  if (Array.isArray(subAny)) {
    return subAny.every((x) => jsonSchemaAccepts(sup, x));
  }

  /* 上界没写 type（如 z.record 的 values 用 unknown）→ 接受 */
  const supType = S["type"];
  if (supType === undefined) {
    /* 只写了 additionalProperties 的字典上界：源得是 object-like */
    if ("additionalProperties" in S) return isObjectLike(T);
    return true;
  }

  const types = Array.isArray(supType) ? (supType as string[]) : [String(supType)];
  const subTypes = Array.isArray(T["type"]) ? (T["type"] as string[]) : T["type"] !== undefined ? [String(T["type"])] : [];

  /* 目标允许 null → 源是否可空都无所谓 */
  const supNonNull = types.filter((t) => t !== "null");
  const subNonNull = subTypes.filter((t) => t !== "null");

  /* 源没有 type（空 schema）时，视为能匹配任何目标非空类型 */
  const effectiveSub = subNonNull.length > 0 ? subNonNull : supNonNull;

  for (const t of effectiveSub) {
    if (!supNonNull.includes(t)) return false;
  }

  /* 同为 object：比 properties（上界没列的键不约束） */
  if (supNonNull.includes("object") && subNonNull.includes("object")) {
    const supProps = (S["properties"] ?? {}) as Record<string, unknown>;
    const subProps = (T["properties"] ?? {}) as Record<string, unknown>;
    const supAdd = S["additionalProperties"];
    /** 上界允许任意额外键（`z.unknown()` 或 true），此时不检查未列出的键 */
    const supOpen = supAdd === undefined || supAdd === true || isUnknownSchema(supAdd);
    const supRequired = new Set((S["required"] as string[] | undefined) ?? []);

    for (const [k, v] of Object.entries(supProps)) {
      if (supRequired.has(k) && !(k in subProps)) return false;
      if (k in subProps && !jsonSchemaAccepts(v, subProps[k])) return false;
    }
    /* 上界封闭（没写 additionalProperties / 写了 false）时，源不能有多余键 */
    if (!supOpen) {
      for (const k of Object.keys(subProps)) {
        if (!(k in supProps)) return false;
      }
    }
  }

  /* 同为 array：比 items */
  if (supNonNull.includes("array") && subNonNull.includes("array")) {
    const si = S["items"];
    const ti = T["items"];
    if (si !== undefined && ti !== undefined) return jsonSchemaAccepts(si, ti);
  }

  return true;
}

function isObjectLike(t: Record<string, unknown>): boolean {
  const ty = t["type"];
  if (Array.isArray(ty)) return ty.includes("object");
  return ty === "object" || ty === undefined;
}

/** `{}` 或 `{type:...}` 之外没有任何约束 —— 等同 unknown。 */
function isUnknownSchema(v: unknown): boolean {
  if (!v || typeof v !== "object") return false;
  return Object.keys(v as object).length === 0;
}
