/**
 * 学情表达式求值器。
 *
 * 用途：让模型在 `evidence` 里给出一条**可机器校验**的断言，代码拿它去和
 * facts 的真实值比对。对不上就说明模型在编理由 —— 整条 flow 重跑。
 *
 * ## 为什么只支持单条比较
 *
 * 支持 `and` / `or` / 括号会让语法变复杂，模型写错的概率上升，
 * 而错误语法与「断言不成立」在语义上必须区分清楚，否则重试理由会误导。
 * 多条件就写多条 evidence —— 每条 evidence 本来就对应「一个字段的核对」。
 *
 * ## 语法
 *
 *     <字段key> <比较符> <字面量>
 *
 *     601674 >= 80
 *     601814 == ""
 *     600713 == "否"
 *     601309 != null
 *
 * 字面量：数字、双引号字符串、`null`。`【空值】` 会被归一成空串（模型
 * 看到空值时会这么写，属于可容忍的等价写法）。
 */

import { err, ok, type Result } from "neverthrow";

export type ExprError =
  | { readonly kind: "syntax"; readonly expr: string; readonly reason: string }
  | { readonly kind: "bad-field"; readonly expr: string; readonly field: string };

export interface ParsedExpr {
  readonly field: string;
  readonly op: "==" | "!=" | ">" | ">=" | "<" | "<=";
  readonly literal: string | number | null;
}

const OPS = [">=", "<=", "==", "!=", ">", "<"] as const;
type Op = (typeof OPS)[number];

const SENTINEL_EMPTY = "【空值】";

export function parseExpr(raw: string): Result<ParsedExpr, ExprError> {
  const expr = raw.trim();
  if (!expr) return err({ kind: "syntax", expr: raw, reason: "表达式为空" });

  for (const op of OPS) {
    const i = expr.indexOf(op);
    if (i <= 0) continue;

    const field = expr.slice(0, i).trim();
    const rhs = expr.slice(i + op.length).trim();

    if (!field) return err({ kind: "syntax", expr, reason: "比较符左边缺少字段 key" });
    if (field.includes(" ")) {
      return err({ kind: "syntax", expr, reason: `字段 key 「${field}」含空格` });
    }
    if (!rhs) return err({ kind: "syntax", expr, reason: "比较符右边缺少字面量" });

    const literal = parseLiteral(rhs);
    if (literal === undefined) {
      return err({ kind: "syntax", expr, reason: `无法解析右值 ${rhs}` });
    }
    return ok({ field, op, literal });
  }

  return err({
    kind: "syntax",
    expr,
    reason: "缺少比较符（支持 == != > >= < <=）",
  });
}

function parseLiteral(raw: string): string | number | null | undefined {
  let t = raw;

  if (
    (t.startsWith("\"") && t.endsWith("\"") && t.length >= 2) ||
    (t.startsWith("'") && t.endsWith("'") && t.length >= 2)
  ) {
    t = t.slice(1, -1);
  }

  if (t === SENTINEL_EMPTY) return "";
  if (t === "null" || t === "NULL" || t === "None") return null;

  if (/^-?\d+(\.\d+)?$/.test(t)) return Number(t);
  return t;
}

/** facts 的读取视图：缺字段与空串必须区分得开。 */
export type FactReader = (field: string) => string | null;

export function evalExpr(
  expr: string,
  read: FactReader,
): Result<{ readonly pass: boolean; readonly actual: string | null; readonly parsed: ParsedExpr }, ExprError> {
  const parsed = parseExpr(expr);
  if (parsed.isErr()) return err(parsed.error);

  const { field, op, literal } = parsed.value;
  const actual = read(field);

  return ok({ pass: compare(actual, op, literal), actual, parsed: parsed.value });
}

function compare(actual: string | null, op: Op, literal: string | number | null): boolean {
  if (op === "==" || op === "!=") {
    const eq = equals(actual, literal);
    return op === "==" ? eq : !eq;
  }

  const a = toNumber(actual);
  const b = typeof literal === "number" ? literal : toNumber(literal);
  if (a === null || b === null) return false;

  switch (op) {
    case ">":
      return a > b;
    case ">=":
      return a >= b;
    case "<":
      return a < b;
    case "<=":
      return a <= b;
  }
}

function equals(actual: string | null, literal: string | number | null): boolean {
  if (literal === null) return actual === null;
  if (actual === null) return false;

  const a = toNumber(actual);
  const b = typeof literal === "number" ? literal : toNumber(literal);
  if (a !== null && b !== null) return a === b;

  return actual.trim() === String(literal).trim();
}

function toNumber(v: string | number | null): number | null {
  if (v === null) return null;
  if (typeof v === "number") return Number.isFinite(v) ? v : null;
  const t = v.trim();
  if (!/^-?\d+(\.\d+)?$/.test(t)) return null;
  return Number(t);
}
