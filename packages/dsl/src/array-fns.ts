/**
 * **数组高阶函数**（map / filter / sortBy / count / findFirst）。
 *
 * ## 为什么住在这里（dsl）而不是 schema 的 builtin 表
 *
 * schema 的 `BuiltinFn.eval` 只拿到**已求值**的实参值。而这几个函数需要
 * 对数组**每个元素**重新求值一段子表达式（谓词 / 投影）—— 必须有 `Expr`
 * 和求值器。schema 不依赖 AST / eval，所以它们住在 dsl。
 *
 * ## 语法：元素相对投影 `.field`
 *
 * 没有 lambda / 闭包。谓词 / 投影用 `.field` 表达「当前元素的这个字段」：
 *
 * ```text
 * sorted   = sortBy(plans, .startTime)          # 按 startTime 排序
 * answered = filter(msgs, .answer != "")         # 过滤 answer 非空
 * names    = map(plans, .title)                   # 投影成标题数组
 * n        = count(plans, .done == true)          # 数满足条件的
 * next     = findFirst(plans, .startTime > now()) # 找第一个满足的
 * ```
 *
 * ## 强类型
 *
 * `.field` 的合法性在编译期用**元素的 object 类型**校验（见 checker）。
 * 排序键/过滤值的类型也跟着 `.field` 的实际类型推 —— 不是自由字符串。
 *
 * ## 只在值位置
 *
 * 这几个函数无 z3 编码，**不能进 `if` 条件**（`cond-encodable` 会拦）。
 * 需要按条件分支时，先赋给字段：`n = count(...); if n > 0 { ... }`。
 */

import type { Expr } from "./ast.js";

/** 一个数组高阶函数的形态。 */
export interface ArrayFn {
  /** 函数名。 */
  readonly name: string;
  /**
   * 参数个数（不含被操作数组本身外的「谓词/投影」）。
   *
   * 所有 5 个都是「(数组, 谓词或投影)」两参。
   */
  readonly arity: 2;
  /**
   * 第 2 个参数的**角色**：
   *
   *   key       排序/投影的字段投影（`.field`）
   *   predicate 布尔谓词（`.field op value`）
   */
  readonly second: "key" | "predicate";
}

export const ARRAY_FNS: readonly ArrayFn[] = [
  { name: "map", arity: 2, second: "key" },
  { name: "filter", arity: 2, second: "predicate" },
  { name: "sortBy", arity: 2, second: "key" },
  { name: "count", arity: 2, second: "predicate" },
  { name: "findFirst", arity: 2, second: "predicate" },
];

const BY_NAME = new Map(ARRAY_FNS.map((f) => [f.name, f]));

/** 按名字取数组函数（不是数组函数返回 undefined）。 */
export function getArrayFn(name: string): ArrayFn | undefined {
  return BY_NAME.get(name);
}

/** 收集表达式里所有 `.field` 投影的字段名（去重）。 */
export function collectProjFields(e: Expr): string[] {
  const out = new Set<string>();
  const walk = (n: unknown): void => {
    if (!n || typeof n !== "object") return;
    const o = n as { kind?: string; field?: unknown; [k: string]: unknown };
    if (o.kind === "proj" && typeof o.field === "string") out.add(o.field);
    for (const v of Object.values(o)) {
      if (Array.isArray(v)) for (const x of v) walk(x);
      else if (v && typeof v === "object") walk(v);
    }
  };
  walk(e);
  return [...out];
}

/**
 * 表达式里是否引用了 `.field` 投影。
 *
 * 用于校验「投影只能出现在数组函数的参数里」—— 出现在别处是写错了。
 */
export function containsProj(e: Expr): boolean {
  const walk = (n: unknown): boolean => {
    if (!n || typeof n !== "object") return false;
    const o = n as { kind?: string; [k: string]: unknown };
    if (o.kind === "proj") return true;
    for (const v of Object.values(o)) {
      if (Array.isArray(v)) {
        if (v.some((x) => walk(x))) return true;
      } else if (v && typeof v === "object" && walk(v)) {
        return true;
      }
    }
    return false;
  };
  return walk(e);
}
