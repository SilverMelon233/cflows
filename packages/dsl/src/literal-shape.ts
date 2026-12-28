/**
 * **字面量形状检查** —— 混合类型数组 / 对象重复键。
 *
 * 这两类错误以前都**静默通过或报得莫名其妙**：
 *
 *   混合数组 `x = [1, "a"]`
 *     `inferArrayElem` 遇到不一致就 `return null`，于是 checker 退回
 *     类型变量 → 报「字段 x 的类型无法确定：元素类型未定」。
 *     用户看到的是一句莫名其妙的「元素类型未定」，而不是真正的原因。
 *
 *   对象重复键 `x = {a: 1, a: "s"}`
 *     字面量直接 `fields[f.key] = t` 后者覆盖前者，完全不报。
 *     错别字/重复粘贴会静默丢字段。
 *
 * 这里把检查抽成**纯 AST 遍历**，供三处复用：
 *
 *   - checker 的字面量登记阶段（flow 语句）
 *   - typeOfAst 的数组/对象分支（模板 / 表达式）
 *   - 编辑器片段校验（fragment-check）
 *
 * 注意：本模块**不做类型推导**（不依赖 TypeEnv），只检查「结构上是否
 * 自洽」—— 元素类型的实际推导仍由调用方负责。
 */

import type { Expr, Pos } from "./ast.js";
import { ignoreNullishField, sameShape, fieldKindName } from "@silvermelon233/cflows-schema";
import type { FieldType } from "@silvermelon233/cflows-schema";

/** 一条形状问题。 */
export interface LiteralShapeIssue {
  readonly pos: Pos;
  readonly message: string;
  readonly hint?: string;
  readonly code?: import("./i18n.js").ErrorCode;
  readonly params?: Readonly<Record<string, string | number>>;
}

/**
 * 判断两个元素类型是否**可共存**于同一个数组。
 *
 * `int` 与 `float` 可共存（数值宽松：结果按 float 算 —— 与函数实参的
 * int→float 放宽同一口径）。其余必须同形（`sameShape`，忽略顶层 nullish）。
 */
function elementsCompatible(a: FieldType, b: FieldType): boolean {
  const x = ignoreNullishField(a);
  const y = ignoreNullishField(b);
  const numeric = (k: string): boolean => k === "int" || k === "float";
  if (numeric(x.kind) && numeric(y.kind)) return true;
  return sameShape(x, y);
}

/**
 * 检查数组字面量的**元素类型是否一致**。
 *
 * @param items   数组元素表达式
 * @param typeOf  元素类型推导（推不出返回 null —— 不误报）
 * @returns 不一致时返回一条问题（指向**第一个**与前面不同的元素）
 */
export function checkArrayItems(
  items: readonly Expr[],
  typeOf: (e: Expr) => FieldType | null,
  arrayPos: Pos,
): LiteralShapeIssue | null {
  if (items.length < 2) return null;

  let acc: FieldType | null = null;
  let accExpr: Expr | null = null;
  for (const it of items) {
    const t = typeOf(it);
    if (!t) continue; /* 推不出 → 交给类型检查，不误报 */
    if (!acc) {
      acc = t;
      accExpr = it;
      continue;
    }
    if (!elementsCompatible(acc, t)) {
      return {
        pos: it.pos,
        message: `数组元素类型不一致：${fieldKindName(t)} 与 ${fieldKindName(acc)} 混用`,
        hint:
          `数组的所有元素必须是同一类型（int 与 float 可以混用）。\n` +
          `前面（第 ${accExpr?.pos.line ?? arrayPos.line} 行）是 ${fieldKindName(acc)}，` +
          `这里是 ${fieldKindName(t)}。`,
        code: "array-elem-mismatch",
        params: { got: fieldKindName(t), want: fieldKindName(acc) },
      };
    }
  }
  return null;
}

/**
 * 检查对象字面量的**重复键**。
 *
 * `{a: 1, a: 2}` 后者会静默覆盖前者 —— 几乎总是笔误或重复粘贴。
 * 返回每个重复键一条问题（指向**重复出现**的那个键）。
 */
export function checkObjectKeys(fields: readonly { readonly key: string; readonly pos: Pos }[]): LiteralShapeIssue[] {
  const out: LiteralShapeIssue[] = [];
  const seen = new Set<string>();
  for (const f of fields) {
    if (seen.has(f.key)) {
      out.push({
        pos: f.pos,
        message: `对象字面量里有重复的键：${f.key}`,
        hint: "后面的值会覆盖前面的 —— 多半是笔误或重复粘贴。请删掉一个或改名。",
        code: "object-duplicate-key",
        params: { key: f.key },
      });
      continue;
    }
    seen.add(f.key);
  }
  return out;
}
