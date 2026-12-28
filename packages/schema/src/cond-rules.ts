/**
 * **条件检查的共享规则** —— `Cond`（存储形态）与 `Expr`（语法形态）共用。
 *
 * ## 为什么需要这一层
 *
 * 条件有两种形态，各有一个检查入口：
 *
 *   `schema/cond-check.ts` 的 `checkCond`       对 **`Cond`**（引擎/compile 用）
 *   `dsl/cond-semantics.ts` 的 `checkCondExpr`  对 **`Expr`**（checker/模板用）
 *
 * 两者的**形态适配**必然不同（一边是叶子算子 + 字段名，一边是 AST），
 * 但**判定规则**必须是同一套，否则同一个条件在两个入口会得到不同结论：
 *
 *   - 可空守卫：非 eq/ne 算子必须 `a!`
 *   - 标量约束：相等比较只对标量
 *   - 字面量取值域：字面量必须能充当目标类型
 *   - elementOf 期望类型：容器是数组时取元素类型
 *
 * 所以把规则抽成本模块的纯函数，两个入口都调它，避免两边慢慢飘移。
 */

import type { FieldType } from "./field-type.js";
import type { Literal } from "./cond.js";
import { sameShape, ignoreNullishField, isScalarType } from "./field-types.js";

/** 这个算子是否要求操作数非 null（`==` / `!=` 是判空，不要求）。 */
export function needsNonNull(op: string): boolean {
  return op !== "eq" && op !== "ne";
}

/**
 * 字面量**类型**能否充当目标类型（语法形态：字面量的类型已知）。
 *
 * 允许「被推断」：`"a"` 是 str，但可以作 enum 字段的取值。
 */
export function literalTypeFits(lit: FieldType, target: FieldType): boolean {
  switch (target.kind) {
    case "str":
      return lit.kind === "str";
    case "enum":
      return lit.kind === "str";
    case "int":
    case "float":
      return lit.kind === "int" || lit.kind === "float";
    case "bool":
      return lit.kind === "bool";
    default:
      return sameShape(ignoreNullishField(lit), ignoreNullishField(target));
  }
}

/** 字面量**值**能否作为该类型的值（存储形态：`Literal` 是 JS 标量）。 */
export function literalValueFits(t: FieldType, lit: Literal): boolean {
  if (lit === null) return t.nullish === true;
  switch (t.kind) {
    case "str":
      return typeof lit === "string";
    case "int":
      return typeof lit === "number" && Number.isInteger(lit);
    case "float":
      return typeof lit === "number";
    case "bool":
      return typeof lit === "boolean";
    case "enum":
      return typeof lit === "string" && t.values.includes(lit);
    default:
      return false;
  }
}

/**
 * 某个算子位置上字面量的**期望类型**（存储形态 `Cond` 用）。
 *
 * `elementOf` 两个方向：
 *
 *   field 是数组（容器）→ values 是要找的元素 → 期望 = 元素类型
 *   field 是标量（元素）→ values 是集合        → 期望 = 字段自身类型
 */
export function expectedLiteralType(op: string, fieldType: FieldType): FieldType | null {
  if (op === "elementOf") {
    return fieldType.kind === "array" ? fieldType.items : fieldType;
  }
  return null;
}

/** 标量类型（相等比较只对它们有意义）—— 复用共享实现。 */
export function isScalarForCond(t: FieldType): boolean {
  return isScalarType(t.kind);
}
