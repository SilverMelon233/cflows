/**
 * 「这个条件能不能落进 `Cond`（存储形态）」的**唯一判定点**。
 *
 * ## 它在整个体系里的位置
 *
 * 三种东西名字很像，职责完全不同：
 *
 *   `Expr`       语法树 —— 通用表达式，什么都能写（值、比较、逻辑、调用）
 *   `CondExpr`   `Expr` 里**能当 `if` 条件**的那部分（布尔表达式）
 *   `Cond`       **存储形态** —— 只有 `{field, op, value/values/otherField}`，
 *                lower 从 `Expr` 产出，进 z3 证明
 *
 * 这个模块判的是 **`Expr` → `Cond` 这一步是否可行**。
 *
 * ## 为什么需要它
 *
 * `Cond` 的操作数只能是**字段名或字面量**。除此之外的任何东西
 * （函数调用、算术、拼接、索引……）都没有对应的存储形态 —— 通俗地说
 * 就是「没有 z3 编码」，编码器拿不到自由变量。
 *
 * 早先这条规则是**隐式**的：parser 只认 8 个算子关键字，于是
 * `if len(x) > 0` 能解析、能过 checker，直到 lower 才报错。更糟的是
 * `elementOf (len(x))` 会把函数调用**静默降级**成 `null`，产出
 * `values: [null]` 的假条件混进 z3 证明。
 *
 * 现在判定收在这一处，checker 和 lower 共用：
 *
 *   checker  调用 → 报错提前到检查阶段
 *   lower    调用 → 防御性兜底
 *
 * ## 为什么模板不受这个限制
 *
 * 模板 `${if ...}` 是**立即求值**的（`evalValue`），不经过 `Cond` 存储、
 * 不进 z3 证明。所以 `${if len(x) > 0}`、`${if a + b > 5}` 都合法。
 * 模板只要求「整体是 bool」，不需要可编码性。
 */

import { isFieldRef, isLiteralExpr, type Expr, type Pos } from "./ast.js";

/** 一条「落不进 `Cond`」的原因。 */
export interface UnencodableIssue {
  readonly pos: Pos;
  readonly message: string;
  readonly hint?: string;
  readonly code?: import("./i18n.js").ErrorCode;
  readonly params?: Readonly<Record<string, string | number>>;
}

/**
 * 单个操作数能否作为 `Cond` 的叶子两侧。
 *
 * `Cond` 只有三种承载方式：
 *
 *   field       字段名
 *   value       字面量
 *   otherField  另一个字段名
 *
 * 所以操作数必须是**字段引用或字面量**。其余一律不行。
 */
function operandIssue(o: Expr, what: string): UnencodableIssue | null {
  if (isFieldRef(o) || isLiteralExpr(o)) return null;

  return {
    pos: o.pos,
    message: `条件里不能直接用这种表达式（${what}）`,
    code: "cond-operand-complex",
    params: { what },
    hint:
      "条件的存储形态（`Cond`）里，操作数只能是字段引用或字面量 —— " +
      "函数调用、算术、拼接的结果没有对应的槽位，也就无法进 z3 证明。\n" +
      "先把结果赋给一个字段：\n" +
      "    n = len(xs);\n" +
      "    if n > 0 { ... }",
  };
}

/**
 * 找出条件里所有「落不进 `Cond`」的位置。
 *
 * 返回空数组 = 可以进 `if`。
 *
 * 递归 AND/OR/NOT，逐个叶子检查。**一次报全部**，不要让用户改一轮
 * 才发现下一个。
 */
export function unencodableIn(c: Expr): UnencodableIssue[] {
  const out: UnencodableIssue[] = [];

  const walk = (node: Expr): void => {
    switch (node.kind) {
      case "bool":
        /* 常量条件，恒真/恒假都能落进 Cond（`true == true` 形态） */
        return;

      case "and":
      case "or":
        for (const x of node.items) walk(x);
        return;

      case "not":
        walk(node.inner);
        return;

      case "compare": {
        const l = operandIssue(node.left, "左侧");
        if (l) out.push(l);
        const r = operandIssue(node.right, "右侧");
        if (r) out.push(r);
        return;
      }

      case "isEmpty": {
        const l = operandIssue(node.left, "左侧");
        if (l) out.push(l);
        return;
      }

      case "elementOf": {
        const l = operandIssue(node.left, "左侧");
        if (l) out.push(l);

        /*
         * 右侧分两种形态：
         *
         *   字面量元组 `("a","b")`   → 每个元素都必须是**字面量**
         *   字段                     → 天然可编码
         *
         * 元组里放非字面量（`("a", len(x))`）同样落不进 `Cond.values`。
         * 这条以前漏了 —— lower 的 `literalValueOf` 会把它降级成 `null`，
         * 产出 `values: [null]` 的静默错误条件。
         */
        if (Array.isArray(node.right)) {
          for (const item of node.right) {
            if (!isLiteralExpr(item)) {
              out.push({
                pos: item.pos,
                message: "elementOf 的字面量元组里只能是字面量",
                code: "cond-elementof-tuple-nonliteral",
                hint:
                  "`values` 存的是**常量集合**。要用字段做集合，写成两侧都是字段/容器的形式：\n" +
                  "    if x elementOf allowed { ... }",
              });
            }
          }
        }
        return;
      }

      case "field":
        /*
         * 裸字段当条件：`if planning.blocked`。
         *
         * **合法** —— lower 会降级成 `field == true`，语义一致。
         * 这是最常用的布尔判断写法，不能拒。
         */
        return;

      case "call":
        /*
         * 整个条件就是一个**函数调用**：
         *
         *   if subsetOf(xs, [...])   ← 返回 bool，但没 Cond 形态
         *   if len(xs)               ← 返回 int，另有 bool 报错
         *
         * 共同点：`Cond` 装不下（没有 `field`/`op` 结构）。
         * 必须在这里报 —— 只靠「整体必须是 bool」不够：
         * `subsetOf` 恰好返回 bool，那条就放行了。
         */
        out.push({
          pos: node.pos,
          message: "这个表达式不能直接作为 if 的条件",
          code: "cond-call-not-encodable",
          hint:
            "条件在存储层是 `Cond`（字段 + 算子），它只能表达字段之间的比较，" +
            "装不下函数调用或算术的结果。\n" +
            "先把结果赋给一个字段：\n" +
            "    ok = subsetOf(xs, [...]);\n" +
            "    if ok { ... }",
        });
        return;

      default:
        /*
         * 算术 / 拼接 / 索引等当条件。checker 的「整体必须 bool」会报，
         * 这里不重复 —— 但也不能静默：它们同样没有 `Cond` 形态。
         */
        out.push({
          pos: node.pos,
          message: "这个表达式不能直接作为 if 的条件",
          code: "cond-call-not-encodable",
          hint:
            "条件只能是比较 / 逻辑 / 集合算子，或者 bool 字段。\n" +
            "先把结果赋给一个字段，再用字段判断。",
        });
        return;
    }
  };

  walk(c);
  return out;
}