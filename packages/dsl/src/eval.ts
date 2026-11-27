/**
 * `.flow` 表达式的**运行期求值**。
 *
 * ## 为什么需要它
 *
 * 模板正文里写的是 `.flow` 代码（`${len(docs) > 0}`、`${for plan in xs {...}}`）。
 * 之前走的是「降级成 Handlebars 再交给渲染器」这条路 —— 结果是**同一段语义
 * 要在两种语法里各实现一遍**，而且两套语义并不一致：
 *
 *   `${if course != null}`  →  `{{#if (ne course null)}}`
 *   Handlebars 的 `ne` 在任一边为 null 时恒 false → 有课程也渲染成「没课程」
 *
 *   `${if !ok}`             →  `{{#if (not ok)}}`，而 `not` helper 根本不存在
 *
 *   `${if a || b}`          →  `{{#if (or a b)}}`，而 `or` 是「字符串兜底」
 *                              返回 string 而非 bool，语义已经偏了
 *
 * 所以改成**直接求值**：模板与 `.flow` 语句共用同一个 parser、同一套语义。
 *
 * ## 条件不在本模块重新实现
 *
 * 引擎里已有唯一权威实现（`engine/cond.ts` 的 `evalCondition`）。这里只做：
 *
 *   1. 把模板里的 `CondExpr` AST 翻译成 `Cond`
 *      —— 规则与 `lower.ts` 翻译节点 `when` 时**逐条对齐**
 *   2. 提供 `read` 回调，从模板作用域（局部变量 + world 字段）取值
 *
 * 于是「编译期 when」「运行期 when」「模板里的 if」三处不可能不一致。
 */

import { evalCondition, type Cond, type Literal } from "@silvermelon233/cflows-schema";
import { helperMap } from "@silvermelon233/cflows-helpers";
import { parseExprCode } from "./parser.js";
import type { CondExpr, CondOperand, Expr } from "./ast.js";

/* ══════════════ 作用域 ══════════════ */

/** 模板作用域：局部变量名 → 值（`for` / `with` 各加一层）。 */
export type EvalScope = Readonly<Record<string, unknown>>;

/** 字段读取器：给完整路径，返回 world 里的值。 */
export type FieldReader = (path: string) => unknown;

/* ══════════════ 值表达式 ══════════════ */

/** 求值一个值表达式（条件形态也支持，插值出 bool 是合法的）。 */
export function evalValue(e: Expr | CondExpr, scope: EvalScope, read: FieldReader): unknown {
  if (e.kind === "bool") return e.value; /* 值与条件两种形态结果相同 */
  if (isCondAst(e)) return evalCondAst(e, scope, read);

  switch (e.kind) {
    case "string":
    case "number":
    case "null":
      return e.kind === "null" ? null : e.value;

    case "array":
      return e.items.map((x) => evalValue(x, scope, read));

    case "object": {
      const out: Record<string, unknown> = {};
      for (const f of e.fields) out[f.key] = evalValue(f.value, scope, read);
      return out;
    }

    case "field":
      return evalField(e.path, scope, read);

    case "call":
      return evalCall(e, scope, read);

    case "arith":
      return evalArith(e, scope, read);

    case "concat":
      return evalConcat(e, scope, read);

    case "attr":
      return evalAttr(e, scope, read);

    case "index":
      return evalIndex(e, scope, read);

    case "slice":
      return evalSlice(e, scope, read);

    case "template":
      /* 模板是一段待渲染的正文，不是值 —— 出现在值位置是写错了 */
      return null;
  }
}

/* ══════════════ 算术 ══════════════ */

/**
 * 算术求值。
 *
 * 只做数值运算；任一侧不是有限数字就返回 null（`if` 里会当作假，
 * 插值里渲染成空串）—— 具体类型错误在编译期已经报过。
 */
function evalArith(
  e: Extract<Expr, { kind: "arith" }>,
  scope: EvalScope,
  read: FieldReader,
): number | null {
  const l = numOf(evalValue(e.left, scope, read));
  const r = numOf(evalValue(e.right, scope, read));
  if (l === null || r === null) return null;

  switch (e.op) {
    case "+": return l + r;
    case "-": return l - r;
    case "*": return l * r;
    case "/": return r === 0 ? null : l / r;
    case "//": return r === 0 ? null : Math.floor(l / r);
    case "%": return r === 0 ? null : l % r;
    case "**": return l ** r;
  }
}

/** 收窄成有限数字；非数字返回 null。 */
function numOf(v: unknown): number | null {
  return typeof v === "number" && Number.isFinite(v) ? v : null;
}

/* ══════════════ 字段访问 ══════════════ */

/**
 * `expr.field` —— 在已求值的结果上取字段。
 *
 * 结果不是对象、或字段不存在 → null（不抛异常）。
 */
function evalAttr(
  e: Extract<Expr, { kind: "attr" }>,
  scope: EvalScope,
  read: FieldReader,
): unknown {
  const target = evalValue(e.target, scope, read);
  if (target === null || target === undefined || typeof target !== "object") return null;
  const v = (target as Record<string, unknown>)[e.field];
  return v === undefined ? null : v;
}

/* ══════════════ 索引与切片 ══════════════ */

/**
 * `arr[i]` —— 越界、非整数下标、`arr` 为 null 一律返回 **null**。
 *
 * 支持负数下标（`-1` 是最后一个），与 Python 一致。
 */
function evalIndex(
  e: Extract<Expr, { kind: "index" }>,
  scope: EvalScope,
  read: FieldReader,
): unknown {
  const target = evalValue(e.target, scope, read);
  if (!Array.isArray(target)) return null;

  const raw = evalValue(e.index, scope, read);
  if (typeof raw !== "number" || !Number.isInteger(raw)) return null;

  /* 负数从末尾数 */
  const i = raw < 0 ? target.length + raw : raw;
  if (i < 0 || i >= target.length) return null;
  return target[i];
}

/**
 * `arr[a:b]` —— **永远返回数组**（越界 / null / 空范围都给 `[]`）。
 *
 * 支持负数下标与省略端点，语义同 Python 切片（`end` 不含）。
 */
function evalSlice(
  e: Extract<Expr, { kind: "slice" }>,
  scope: EvalScope,
  read: FieldReader,
): unknown[] {
  const target = evalValue(e.target, scope, read);
  if (!Array.isArray(target)) return [];

  const n = target.length;

  /** 下标求值 + 负数归一；非数值返回 undefined（表示用默认值）。 */
  const bound = (expr: Expr | undefined, dflt: number): number => {
    if (!expr) return dflt;
    const v = evalValue(expr, scope, read);
    if (typeof v !== "number" || !Number.isInteger(v)) return dflt;
    return v < 0 ? Math.max(0, n + v) : v;
  };

  const start = Math.min(Math.max(bound(e.start, 0), 0), n);
  const end = Math.min(Math.max(bound(e.end, n), 0), n);
  if (start >= end) return [];
  return target.slice(start, end);
}

/* ══════════════ 拼接 ══════════════ */

/**
 * 拼接求值：`<>` 拼字符串、`++` 拼数组。
 *
 * 类型不匹配时返回空串 / 空数组 —— 编译期已经报过错，
 * 这里只做兜底（不抛异常，免得一个坏数据炸掉整段提示词）。
 */
function evalConcat(
  e: Extract<Expr, { kind: "concat" }>,
  scope: EvalScope,
  read: FieldReader,
): string | unknown[] {
  const l = evalValue(e.left, scope, read);
  const r = evalValue(e.right, scope, read);

  if (e.op === "<>") {
    /*
     * 只拼字符串 —— 数组等非标量不参与（编译期已报错，这里兜底成空串，
     * 避免把 `[1,2]` 静默拼成 `"1,2"`）。
     */
    const str = (v: unknown): string | null =>
      v === null || v === undefined ? "" : typeof v === "string" ? v : null;
    const ls = str(l);
    const rs = str(r);
    if (ls === null || rs === null) return "";
    return ls + rs;
  }

  /* `++`：数组拼接 */
  return [
    ...(Array.isArray(l) ? l : []),
    ...(Array.isArray(r) ? r : []),
  ];
}

/* ══════════════ 条件 ══════════════ */

/** 条件 AST → `Cond` → 引擎的权威求值器。 */
export function evalCondAst(c: CondExpr, scope: EvalScope, read: FieldReader): boolean {
  return evalCondition(condAstToCond(c, scope, read), (path) => evalField(path, scope, read));
}

/**
 * 条件 AST → `Cond`。
 *
 * **规则逐条对齐 `lower.ts` 的 `compareCond` / `elementOfCond`**：
 * 那边是编译 `when`，这边是渲染模板 —— 两处必须同语义。
 */
function condAstToCond(c: CondExpr, scope: EvalScope, read: FieldReader): Cond {
  switch (c.kind) {
    case "bool":
      /*
       * `if true` / `if false`。
       *
       * Cond 没有「常量」形态，而模板里确实会出现常量分支（生成器出来的
       * `{{#if true}}` 很常见）。用 `all: []` / `any: []` 表达恒真恒假：
       * `every` 空数组是 true、`some` 空数组是 false —— 这是集合语义的
       * 自然推论，不需要引入哨兵字段。
       */
      return c.value ? { all: [] } : { any: [] };

    case "not":
      return { not: condAstToCond(c.inner, scope, read) };

    case "and":
      return { all: c.items.map((x) => condAstToCond(x, scope, read)) };

    case "or":
      return { any: c.items.map((x) => condAstToCond(x, scope, read)) };

    case "compare":
      return compareCond(c, scope, read);

    case "elementOf":
      return membershipCond(c.left, c.right, "elementOf", scope, read);

    case "subsetOf":
      return membershipCond(c.left, c.right, "subsetOf", scope, read);
  }
}

/**
 * 比较 —— 与 lower.ts 完全相同的四种组合。
 *
 * 唯一的差别：模板里的操作数允许函数调用（`len(xs) > 0`），
 * 那种情况先把两边求值成字面量再比。`lower.ts` 在节点 `when` 上禁止
 * 函数调用，是因为 `Cond.field` 只能是字段名 —— 而模板是**立即求值**的，
 * 没有这个限制。
 */
function compareCond(
  c: Extract<CondExpr, { kind: "compare" }>,
  scope: EvalScope,
  read: FieldReader,
): Cond {
  const l = c.left;
  const r = c.right;

  /* 字段 vs 字面量 */
  if (l.kind === "field" && r.kind === "literal") {
    return {
      field: l.path,
      op: c.op,
      value: r.value,
      ...(l.nonNull ? { nonNull: true } : {}),
    } as Cond;
  }

  /* 字面量 vs 字段 —— 反转比较方向 */
  if (l.kind === "literal" && r.kind === "field") {
    return {
      field: r.path,
      op: flipOp(c.op),
      value: l.value,
      ...(r.nonNull ? { nonNull: true } : {}),
    } as Cond;
  }

  /* 字段 vs 字段 */
  if (l.kind === "field" && r.kind === "field") {
    return {
      field: l.path,
      op: c.op,
      otherField: r.path,
      ...(l.nonNull ? { nonNull: true } : {}),
      ...(r.nonNull ? { otherNonNull: true } : {}),
    } as Cond;
  }

  /*
   * 至少一边是函数调用（或两侧都是字面量）—— **立即求值后做常量比较**。
   *
   * 这条路不能在 `lower.ts` 里走（那里没有运行期），但在模板渲染时是完全
   * 正常的：`${if len(docs) > 0}` 就是要把 `len(docs)` 先算出来。
   */
  const leftVal = operandValue(l, scope, read);
  const rightVal = operandValue(r, scope, read);
  return literalCompareCond(leftVal, c.op, rightVal);
}

/** 两侧都是已知值的比较 —— 直接算出真假，包成常量条件。 */
function literalCompareCond(l: unknown, op: string, r: unknown): Cond {
  const pass = (() => {
    switch (op) {
      case "eq": return deepEqual(l, r);
      case "ne": return !deepEqual(l, r);
      /* 有序比较只认数值，null / 字符串一律 false（与算子定义一致） */
      case "gt": return num(l) !== null && num(r) !== null && num(l)! > num(r)!;
      case "gte": return num(l) !== null && num(r) !== null && num(l)! >= num(r)!;
      case "lt": return num(l) !== null && num(r) !== null && num(l)! < num(r)!;
      case "lte": return num(l) !== null && num(r) !== null && num(l)! <= num(r)!;
      default: return false;
    }
  })();
  return pass ? { all: [] } : { any: [] };
}

function num(v: unknown): number | null {
  return typeof v === "number" && Number.isFinite(v) ? v : null;
}

/**
 * 相等比较 —— 与 z3 那套 / `evalLeaf` 的 `eq` 保持一致：
 *
 *   - 标量按值比（数字与字符串不混比）
 *   - 数组/对象之间**不判相等**（规则：容器之间一律视为不相等）
 */
function deepEqual(a: unknown, b: unknown): boolean {
  if (a === null || b === null) return a === b;
  if (Array.isArray(a) || Array.isArray(b)) return false;
  if (typeof a === "object" || typeof b === "object") return false;
  return a === b;
}

/**
 * `x elementOf container` / `x subsetOf container`。
 *
 * 与 `lower.ts` 的 `elementOfCond` 相同的两种形态：
 *
 *   右侧是**字段**   → { field: 容器, op, values/otherField: 元素 }
 *   右侧是**元组**   → { field: 元素, op, values: 元组 }
 */
function membershipCond(
  left: CondOperand,
  right: readonly Expr[] | { readonly kind: "field"; readonly path: string; readonly nonNull: boolean },
  op: "elementOf" | "subsetOf",
  scope: EvalScope,
  read: FieldReader,
): Cond {
  /* ── 容器是字面量元组：field 放元素这一侧 ── */
  if (Array.isArray(right)) {
    const values = (right as readonly Expr[]).map((x) => toLiteral(evalValue(x, scope, read)));

    if (left.kind === "field") {
      return {
        field: left.path,
        op,
        values,
        ...(left.nonNull ? { nonNull: true } : {}),
      } as unknown as Cond;
    }

    /*
     * 元素本身是字面量 / 调用结果 → 两侧都是常量。
     * `Cond` 的 `literal` 左操作数形态正好表达这个：
     *   { literal: "a", op: elementOf, values: [...] }
     */
    return { literal: toLiteral(operandValue(left, scope, read)), op, values } as unknown as Cond;
  }

  /* ── 容器是字段 ── */
  const container = (right as { readonly path: string }).path;

  if (left.kind === "field") {
    return {
      field: container,
      op,
      otherField: left.path,
      ...(left.nonNull ? { nonNull: true } : {}),
    } as unknown as Cond;
  }

  /* 元素是字面量 / 调用结果：{ field: 容器, op, values: [元素] } */
  return {
    field: container,
    op,
    values: [toLiteral(operandValue(left, scope, read))],
  } as unknown as Cond;
}

/** 比较符左右对调时算子要反转（与 lower.ts 的 flipOp 一致）。 */
function flipOp(op: "eq" | "ne" | "gt" | "gte" | "lt" | "lte"): "eq" | "ne" | "gt" | "gte" | "lt" | "lte" {
  switch (op) {
    case "gt": return "lt";
    case "gte": return "lte";
    case "lt": return "gt";
    case "lte": return "gte";
    default: return op;
  }
}

/* ══════════════ 操作数 ══════════════ */

/** 把任意求值结果收窄成 `Cond` 能承载的 `Literal`。 */
function toLiteral(v: unknown): Literal {
  if (v === null || v === undefined) return null;
  if (typeof v === "string" || typeof v === "number" || typeof v === "boolean") return v;
  /* 容器/对象不能进 Cond 的字面量位（编译期已拦）——退化成 null */
  return null;
}

/** 操作数的值（字面量 / 字段 / 调用一律求值）。 */
function operandValue(o: CondOperand, scope: EvalScope, read: FieldReader): unknown {
  switch (o.kind) {
    case "literal":
      return o.value;
    case "field":
      return evalField(o.path, scope, read);
    case "call":
      return evalValue(o.expr, scope, read);
  }
}

/** 字段名 → 值。局部变量优先，其次 world 字段。 */
function evalField(path: string, scope: EvalScope, read: FieldReader): unknown {
  const head = path.split(".")[0]!;
  if (head in scope) {
    const rest = path.slice(head.length);
    const v = rest ? walkPath(scope[head], rest) : scope[head];
    return v === undefined ? null : v;
  }
  const v = read(path);
  return v === undefined ? null : v;
}

/** 沿 `.a.b` / `.0.c` 下钻。 */
function walkPath(v: unknown, rest: string): unknown {
  let cur = v;
  for (const seg of rest.split(".").slice(1)) {
    if (cur === null || cur === undefined) return undefined;
    if (Array.isArray(cur) && /^\d+$/.test(seg)) {
      cur = cur[Number(seg)];
      continue;
    }
    cur = (cur as Record<string, unknown>)[seg];
  }
  return cur;
}

/* ══════════════ 函数 / helper ══════════════ */

/**
 * 调用求值。
 *
 * 模板里的调用只能是 **helper**（纯值变换）。注册函数（`kb.search`）会产生
 * 节点，在模板里调它是写错了 —— checker 编译期已拦。
 *
 * 位置参数在 AST 里的名字是下标字符串（`"0"`、`"1"`），关键字参数是名字。
 * 模板里只会有位置参数，但排序比按数组顺序更稳妥。
 */
function evalCall(e: Extract<Expr, { kind: "call" }>, scope: EvalScope, read: FieldReader): unknown {
  const fn = helperMap()[e.fn];
  if (!fn) return undefined;

  const args = [...e.args]
    .sort((a, b) => Number(a.name) - Number(b.name))
    .map((a) => evalValue(a.value, scope, read));

  const out = fn(...args);

  /* 投影 `f(x).field` */
  if (e.project !== undefined) {
    return out === null || out === undefined ? undefined : (out as Record<string, unknown>)[e.project];
  }
  return out;
}

/* ══════════════ 判定 ══════════════ */

function isCondAst(e: Expr | CondExpr): e is CondExpr {
  switch (e.kind) {
    case "compare":
    case "elementOf":
    case "subsetOf":
    case "and":
    case "or":
    case "not":
      return true;
    default:
      return false;
  }
}

/** 解析 + 求值一段代码（给 `renderTemplate` 的 `evalExpr` 用）。 */
export function evalCode(code: string, scope: EvalScope, read: FieldReader): unknown {
  const parsed = parseExprCode(code);
  if (!parsed.expr) return undefined;
  return evalValue(parsed.expr, scope, read);
}

/* ══════════════ 编译期：条件 AST → Cond（不变量求值） ══════════════ */

/**
 * 把条件 AST 翻译成 `Cond`，**不追求值**（编译期用）。
 *
 * 与 `condAstToCond` 的区别：
 *
 *   运行期版  字段 → 读值；字面量 → 值；调用 → 求值
 *   编译期版  字段 → 保留字段名；调用 → 无法表达，返回 null
 *
 * 返回 null 表示「这个条件翻译不成 `Cond`」——典型是 `len(xs) > 0`：
 * `Cond` 的 field 只能是字段名，装不下函数调用的结果。这类条件由
 * 类型检查覆盖（`len` 返回 int、`int > 0` 合法），不需要 Cond 语义检查。
 */
export function condAstToStaticCond(c: CondExpr): Cond | null {
  switch (c.kind) {
    case "bool":
      return c.value ? { all: [] } : { any: [] };

    case "not": {
      const inner = condAstToStaticCond(c.inner);
      return inner ? { not: inner } : null;
    }

    case "and":
    case "or": {
      const parts = c.items.map(condAstToStaticCond);
      if (parts.some((p) => p === null)) return null;
      return c.kind === "and"
        ? { all: parts as Cond[] }
        : { any: parts as Cond[] };
    }

    case "compare": {
      const l = c.left;
      const r = c.right;

      /* 字段 vs 字面量 */
      if (l.kind === "field" && r.kind === "literal") {
        return {
          field: l.path,
          op: c.op,
          value: r.value,
          ...(l.nonNull ? { nonNull: true } : {}),
        } as Cond;
      }
      /* 字面量 vs 字段 */
      if (l.kind === "literal" && r.kind === "field") {
        return {
          field: r.path,
          op: flipOp(c.op),
          value: l.value,
          ...(r.nonNull ? { nonNull: true } : {}),
        } as Cond;
      }
      /* 字段 vs 字段 */
      if (l.kind === "field" && r.kind === "field") {
        return {
          field: l.path,
          op: c.op,
          otherField: r.path,
          ...(l.nonNull ? { nonNull: true } : {}),
          ...(r.nonNull ? { otherNonNull: true } : {}),
        } as Cond;
      }
      /* 含函数调用 —— Cond 装不下 */
      return null;
    }

    case "elementOf":
    case "subsetOf": {
      const op = c.kind;
      const right = c.right;

      /* 容器是字面量元组 */
      if (Array.isArray(right)) {
        const raw = (right as readonly Expr[]).map(staticLiteralOf);
        if (raw.some((v) => v === undefined)) return null;
        const values = raw as (string | number | boolean | null)[];
        if (c.left.kind === "field") {
          return {
            field: c.left.path,
            op,
            values,
            ...(c.left.nonNull ? { nonNull: true } : {}),
          } as unknown as Cond;
        }
        return null;
      }

      /* 容器是字段 */
      const container = (right as { readonly path: string }).path;
      if (c.left.kind === "field") {
        return {
          field: container,
          op,
          otherField: c.left.path,
          ...(c.left.nonNull ? { nonNull: true } : {}),
        } as unknown as Cond;
      }
      if (c.left.kind === "literal") {
        return { field: container, op, values: [c.left.value] } as unknown as Cond;
      }
      return null;
    }
  }
}

/** 编译期能确定的字面量；含字段/调用时返回 null。 */
function staticLiteralOf(e: Expr): string | number | boolean | null | undefined {
  if (e.kind === "string" || e.kind === "number" || e.kind === "bool") return e.value;
  if (e.kind === "null") return null;
  return undefined;
}
