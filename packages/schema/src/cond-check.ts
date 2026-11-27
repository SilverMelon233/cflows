/**
 * 条件（`Cond`）的**语义检查** —— 编译节点 `when` 与模板 `if` 共用。
 *
 * ## 为什么要抽出来
 *
 * 引擎里有两处会写条件：
 *
 *   1. `.flow` 的 `if` 语句 → 节点的 `when`
 *   2. 模板里的 `${if cond { ... }}`
 *
 * 两处**必须同一套规则**。之前只有第 1 处有检查，于是：
 *
 *   if a > 0 { }              （a 可空）→ 编译报错 null-unguarded
 *   ${if a > 0 { }}           （a 可空）→ **静默通过**，运行期恒假
 *
 * 同一个语义、两套标准，是最难排查的那类不一致。所以这里把规则抽成
 * 纯函数：输入 `Cond` + 字段类型表，输出问题列表。
 *
 * ## 为什么可以复用
 *
 * 这些规则**只依赖 `Cond` 与字段类型**，完全不依赖节点图：
 *
 *   - `operator-wrong-type`    算子是否适用该字段类型
 *   - `null-unguarded`         可空字段参与有序比较/集合算子必须 `a!`
 *   - `useless-null-compare`   非可空字段写 `== null` 恒假
 *   - `literal-out-of-domain`  字面量是否在 enum 取值内
 *
 * 所以模板的 if 只要先把条件翻译成 `Cond`（`flow/eval.ts` 的
 * `condAstToCond`），就能拿到**同一批检查**，不写一行重复规则。
 */

import type { Cond, Literal, OpName } from "./cond.js";
import { leftFieldOf, opDef, otherFieldOf, otherNonNullOf } from "./cond.js";
import type { FieldType } from "./field-type.js";
import { fieldKindName } from "./field-types.js";
import { sameShape, ignoreNullishField } from "./field-types.js";

/* ══════════════ 问题 ══════════════ */

export type CondIssue =
  | {
      readonly kind: "operator-wrong-type";
      readonly op: string;
      readonly field: string;
      readonly actual: string;
      readonly allowed: readonly string[];
    }
  | {
      readonly kind: "useless-null-compare";
      readonly field: string;
      readonly op: string;
      readonly actual: string;
    }
  | { readonly kind: "null-unguarded"; readonly field: string; readonly op: string }
  | {
      readonly kind: "literal-out-of-domain";
      readonly field: string;
      readonly literal: string;
      readonly allowed: readonly string[];
    };

/* ══════════════ 叶子 ══════════════ */

/** 展开条件树取出所有叶子（带算子与操作数的扁平静态视图）。 */
export interface CondLeaf {
  readonly op: OpName;
  /** 字段名；左操作数是字面量时为 null。 */
  readonly field: string | null;
  /** `a!` */
  readonly nonNull: boolean;
  /** `a > b` 的右值字段。 */
  readonly otherField?: string;
  /** `b!` */
  readonly otherNonNull: boolean;
  /** 这个叶子的字面量（`value` 或 `values`）。 */
  readonly literals: readonly Literal[];
  /** 左操作数本身是字面量时的值（`"a" elementOf xs`）。 */
  readonly literalLeft?: Literal;
}

/** 展开条件树，取出所有叶子。 */
export function condLeaves(c: Cond, out: CondLeaf[] = []): CondLeaf[] {
  if ("all" in c) {
    for (const x of c.all) condLeaves(x, out);
    return out;
  }
  if ("any" in c) {
    for (const x of c.any) condLeaves(x, out);
    return out;
  }
  if ("not" in c) {
    condLeaves(c.not, out);
    return out;
  }

  const of = otherFieldOf(c);
  const o = c as { value?: Literal; values?: readonly Literal[]; literal?: Literal };
  out.push({
    op: c.op,
    field: leftFieldOf(c),
    nonNull: (c as { nonNull?: boolean }).nonNull === true,
    otherNonNull: otherNonNullOf(c),
    ...(of ? { otherField: of } : {}),
    literals: Array.isArray(o.values) ? o.values : o.value === undefined ? [] : [o.value],
    ...(o.literal !== undefined ? { literalLeft: o.literal } : {}),
  });
  return out;
}

/* ══════════════ 检查 ══════════════ */

export interface CheckCondOptions {
  /**
   * 是否要考虑 **z3 编码能力**的限制。
   *
   * - `true`（编译节点 `when`）：完整检查。`eq` / `ne` 对 array/map/object
   *   会一并拒掉 —— z3 里这些类型没有可比较的 term。
   *
   * - `false`（模板 `${if}`）：**跳过 `eq`/`ne` 的类型限制**。模板是立即
   *   求值，不需要 z3 编码，所以 `${if course != null}`（course 是对象）
   *   是完全合法的判空，不该报错。
   *
   *   但有序比较只认数值、`elementOf` 只认容器这些是**语义**约束，
   *   两种场景都要检查 —— 它们与 z3 无关。
   */
  readonly z3Encodable?: boolean;
}

/**
 * 检查一个条件。
 *
 * @param resolve 字段名 → 类型；查不到返回 null（未知字段由调用方另行报错）
 */
export function checkCond(
  c: Cond,
  resolve: (path: string) => FieldType | null,
  opts: CheckCondOptions = {},
): CondIssue[] {
  const issues: CondIssue[] = [];
  const z3 = opts.z3Encodable !== false;

  for (const leaf of condLeaves(c)) {
    const def = opDef(leaf.op);
    const f = leaf.field;

    /* ── ① 左侧字段的类型必须被算子接受 ── */
    const t = f !== null ? resolve(f) : undefined;
    if (t && f !== null) {
      const allowed = def.fieldKinds;
      /* 模板里 eq/ne 不受 z3 的类型限制（对象判空是合法的） */
      const checkKind = z3 || (leaf.op !== "eq" && leaf.op !== "ne");
      if (checkKind && allowed && !allowed.includes(t.kind)) {
        issues.push({
          kind: "operator-wrong-type",
          op: leaf.op,
          field: f,
          actual: fieldKindName(t),
          allowed,
        });
      }

      /* ── ② 可空字段参与有序比较/集合算子必须写 `a!` ── */
      if (t.nullish === true && !leaf.nonNull && needsNonNull(leaf.op)) {
        issues.push({ kind: "null-unguarded", field: f, op: leaf.op });
      }
    }

    /* ── ③ 非可空字段写 `== null` / `!= null` 恒假 ── */
    if (t && t.nullish !== true) {
      const isNullLit =
        (leaf.op === "eq" || leaf.op === "ne") &&
        !leaf.otherField &&
        leaf.literals.length === 1 &&
        leaf.literals[0] === null;
      if (isNullLit) {
        issues.push({
          kind: "useless-null-compare",
          field: f ?? "",
          op: leaf.op,
          actual: fieldKindName(t),
        });
      }
    }

    /* ── ④ 字面量必须在字段的取值域内 ── */
    if (t) {
      const expected = expectedLiteralType(leaf.op, t);
      if (expected) {
        for (const lit of leaf.literals) {
          if (literalFits(expected, lit)) continue;
          issues.push({
            kind: "literal-out-of-domain",
            field: f ?? "",
            literal: String(lit),
            allowed: [fieldKindName(expected)],
          });
          break;
        }
      }
    }

    /* ── ⑤ 右值是字段时（`a > b` / `x elementOf container`）── */
    if (leaf.otherField) {
      const ot = resolve(leaf.otherField);

      if ((leaf.op === "elementOf" || leaf.op === "subsetOf") && t && ot) {
        const elem = t.kind === "array" ? t.items : null;
        if (!elem) {
          /* ① 已报 operator-wrong-type，不重复 */
        } else if (!isScalarKind(elem.kind)) {
          issues.push({
            kind: "operator-wrong-type",
            op: leaf.op,
            field: f ?? "",
            actual: fieldKindName(elem),
            allowed: ["str", "int", "float", "bool", "enum"],
          });
        } else if (!sameShape(ignoreNullishField(elem), ignoreNullishField(ot))) {
          issues.push({
            kind: "operator-wrong-type",
            op: leaf.op,
            field: leaf.otherField,
            actual: fieldKindName(ot),
            allowed: [fieldKindName(elem)],
          });
        } else if (ot.nullish === true && !leaf.otherNonNull) {
          issues.push({ kind: "null-unguarded", field: leaf.otherField, op: leaf.op });
        }
        continue;
      }

      if (ot) {
        const otherAllowed = def.otherKinds;
        if (otherAllowed && !otherAllowed.includes(ot.kind)) {
          issues.push({
            kind: "operator-wrong-type",
            op: leaf.op,
            field: leaf.otherField,
            actual: fieldKindName(ot),
            allowed: otherAllowed,
          });
        }
        if (ot.nullish === true && !leaf.otherNonNull && needsNonNull(leaf.op)) {
          issues.push({ kind: "null-unguarded", field: leaf.otherField, op: leaf.op });
        }
      }
    }
  }

  return issues;
}

/* ══════════════ 辅助 ══════════════ */

/** 这个算子是否要求操作数非 null。 */
function needsNonNull(op: OpName): boolean {
  return op !== "eq" && op !== "ne";
}

function isScalarKind(kind: string): boolean {
  return kind === "str" || kind === "int" || kind === "float" || kind === "bool" || kind === "enum";
}

/**
 * 某个算子位置上字面量的**期望类型**。
 *
 * `elementOf` 两个方向：
 *
 *   field 是数组（容器）→ values 是要找的元素 → 期望 = 元素类型
 *   field 是标量（元素）→ values 是集合        → 期望 = 字段自身类型
 *
 * 与运行期一致（运行期也是看容器是不是数组）。
 */
function expectedLiteralType(op: OpName, fieldType: FieldType): FieldType | null {
  if (op === "elementOf") {
    return fieldType.kind === "array" ? fieldType.items : fieldType;
  }
  if (op === "subsetOf") {
    return fieldType.kind === "array" ? fieldType.items : null;
  }
  return null;
}

/** 一个字面量能否作为该类型的值。 */
function literalFits(t: FieldType, lit: Literal): boolean {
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
