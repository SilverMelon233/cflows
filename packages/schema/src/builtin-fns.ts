/**
 * 语言内建函数 —— 与 `<>` / `++` **同一层**，不走 helper 注册表。
 *
 * ## 什么是「内建函数」
 *
 * 三个层次必须分清：
 *
 *   **算子**（`schema/cond.ts` 的 `OPS`）
 *     只能出现在 **if 条件**里。有 z3 编码 → 能进覆盖证明。
 *     例：`n > 0`、`docs elementOf ("a")`、`docs isEmpty`
 *
 *   **内建函数**（本文件）
 *     只能出现在**值位置**（赋值右侧、模板插值）。
 *     **没有** z3 编码 → 不能进条件，但结果可以赋给字段。
 *     例：`n = len(docs)`、`ok = docs subsetOf ("a","b")`
 *
 *   **helper**（`@cflows/cflows-helpers`）
 *     只能出现在**模板** `${...}` 里。既不进条件也不能赋值。
 *
 * ## 为什么 subsetOf 从算子降级到这里
 *
 * 它原本是算子，但 `encode: () => null` —— 字面量形态**根本不可编码**，
 * 意味着用它做条件的分支在覆盖证明里被视为「永不执行」，会误报
 * not-exhaustive。降级成函数后：
 *
 *   ok = docs subsetOf ("a","b")     ← 值位置，能赋值
 *   if ok { ... }                     ← ok 是 bool 字段，z3 完全可编码
 *
 * 语义更清晰，且**能进证明**。
 *
 * ## 为什么 len 也在这里
 *
 * array 在 z3 里是 set codec（成员布尔），**没有「长度」概念**，所以
 * `len` 无法编码成算子。但它是纯语言操作（不涉及业务），所以做内建
 * 函数而不是让每个项目自己注册 helper。
 */

import type { FieldType } from "./field-type.js";
import { registerName } from "./names.js";

/** 一个内建函数的声明。 */
export interface BuiltinFn {
  readonly name: string;
  /**
   * 返回类型。
   *
   * 必须**静态可知** —— 内建函数不参与类型变量推导（那是 TypeEnv 的事）。
   * `len`/`subsetOf` 都返回确定的 int/bool，够用。
   */
  readonly ret: FieldType;
  /**
   * 检查实参类型是否合法；返回 null 表示通过，否则是错误说明。
   */
  readonly checkArgs: (argTypes: readonly FieldType[]) => string | null;
  /**
   * 运行期求值。**必须纯**（无副作用、不抛异常）。
   */
  readonly eval: (args: readonly unknown[]) => unknown;
}

/** 数组元素是不是标量（`subsetOf` / `elementOf` 的共同前提）。 */
function isScalarKind(t: FieldType): boolean {
  return (
    t.kind === "str" ||
    t.kind === "int" ||
    t.kind === "float" ||
    t.kind === "bool" ||
    t.kind === "enum"
  );
}

function kindName(t: FieldType | undefined): string {
  if (!t) return "未知";
  switch (t.kind) {
    case "array":
      return `array<${kindName(t.items)}>`;
    case "object":
      return `object{${Object.keys(t.fields).join(",")}}`;
    case "enum":
      return `enum(${t.values.join("|")})`;
    default:
      return t.kind;
  }
}

/**
 * 内建函数表。
 *
 * ## 收录标准
 *
 * 只收**纯语言操作**——不涉及任何业务概念，任何项目都用得上：
 *
 *   len        长度（数组/字符串/对象）
 *   subsetOf   子集判断 ← 从算子降级而来
 *
 * ## 刻意不收的
 *
 *   trim / lower / upper / join …   → 这些留给 helper（模板层）或 stdlib 包
 *   profileBasic / courseStats …    → 业务语义，必须在宿主的 helper 里
 */
export const BUILTIN_FNS: Record<string, BuiltinFn> = {
  /**
   * `len(v)` —— 长度。
   *
   *   array<T>  → 元素个数
   *   str       → 字符数
   *   object    → 字段个数
   *
   * 其他类型（数值/布尔/null）编译期拒绝。
   */
  len: {
    name: "len",
    ret: { kind: "int" },
    checkArgs: (ts) => {
      if (ts.length !== 1) return `len 需要 1 个参数，实际 ${ts.length} 个`;
      const t = ts[0]!;
      const ok =
        t.kind === "array" ||
        t.kind === "str" ||
        t.kind === "object" ||
        /* 可空容器也允许：null 当 0 */
        t.nullish === true;
      return ok ? null : `len 只接受 array / str / object，实际是 ${kindName(t)}`;
    },
    eval: ([v]) => {
      if (Array.isArray(v)) return v.length;
      if (typeof v === "string") return v.length;
      if (v && typeof v === "object") return Object.keys(v).length;
      return 0;
    },
  },

  /**
   * `xs subsetOf allowed` —— `xs` 的每个元素都在 `allowed` 里。
   *
   * 从算子降级而来（原 `OPS.subsetOf` 的 `encode` 返回 null，
   * 做条件时覆盖证明会失效）。
   *
   * 空数组是任何集合的子集（数学惯例）→ `[] subsetOf (...) === true`。
   */
  subsetOf: {
    name: "subsetOf",
    ret: { kind: "bool" },
    checkArgs: (ts) => {
      if (ts.length !== 2) return `subsetOf 需要 2 个参数（子集, 允许集合），实际 ${ts.length} 个`;
      const [a, b] = ts as [FieldType, FieldType];
      if (a.kind !== "array" || !isScalarKind(a.items)) {
        return `subsetOf 的第一个参数必须是标量数组，实际是 ${kindName(a)}`;
      }
      if (b.kind !== "array" || !isScalarKind(b.items)) {
        return `subsetOf 的第二个参数必须是标量数组，实际是 ${kindName(b)}`;
      }
      /* 元素类型必须一致 —— 与 `++` 的规则对齐（拒绝隐式转换） */
      if (a.items.kind !== b.items.kind) {
        return `subsetOf 两侧元素类型必须一致：${kindName(a.items)} vs ${kindName(b.items)}`;
      }
      return null;
    },
    eval: ([xs, allowed]) => {
      if (!Array.isArray(xs) || !Array.isArray(allowed)) return false;
      const set = new Set(allowed.map((x) => JSON.stringify(x)));
      return xs.every((e) => set.has(JSON.stringify(e)));
    },
  },
};

/** 全部内建函数名（供「模板里可用的名字」这类检查使用）。 */
export const BUILTIN_FN_NAMES: readonly string[] = Object.keys(BUILTIN_FNS);

/*
 * 加载即登记到全局名空间 —— 内建函数名是**保留名**，
 * 任何 function / helper / 变量都不许占用。
 */
for (const name of BUILTIN_FN_NAMES) {
  registerName(name, "builtin");
}

/** 是否是内建函数名。 */
export function isBuiltinFn(name: string): boolean {
  return Object.prototype.hasOwnProperty.call(BUILTIN_FNS, name);
}

/** 取内建函数声明。 */
export function getBuiltinFn(name: string): BuiltinFn | undefined {
  return BUILTIN_FNS[name];
}
