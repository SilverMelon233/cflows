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

import { evalCondition, getBuiltinFn, type Cond, type Literal } from "@silvermelon233/cflows-schema";
import { helperMap } from "@silvermelon233/cflows-helpers";
import { parseExprCode } from "./parser.js";
import { isBoolExpr, isLiteralExpr, literalValueOf, type CondExpr, type Expr } from "./ast.js";

/* ══════════════ 作用域 ══════════════ */

/** 模板作用域：局部变量名 → 值（`for` / `with` 各加一层）。 */
export type EvalScope = Readonly<Record<string, unknown>>;

/** 字段读取器：给完整路径，返回 world 里的值。 */
export type FieldReader = (path: string) => unknown;

/* ══════════════ 值表达式 ══════════════ */

/** 求值一个值表达式（条件形态也支持，插值出 bool 是合法的）。 */
export function evalValue(e: Expr | CondExpr, scope: EvalScope, read: FieldReader): unknown {
  if (e.kind === "bool") return e.value; /* 值与条件两种形态结果相同 */
  if (isBoolExpr(e)) return evalCondAst(e, scope, read);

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

/**
 * 求值一个**布尔表达式**（比较 / 逻辑 / 集合算子）。
 *
 * ## 为什么不再翻译成 `Cond`
 *
 * 早先这里是「`CondExpr` → `Cond` → `evalCondition`」，因为引擎有权威的
 * 条件求值器，想复用它。但那条路要求把操作数塞进 `Cond` 的
 * `field` / `value` / `otherField` 三个槽位 —— 于是 `len(x) > 0` 这种
 * **模板里完全正常**的写法根本表达不了，只能特判跳过。
 *
 * 现在直接对 `Expr` 求值：
 *
 *   比较    两边各自 evalValue，再按 op 比
 *   集合    elementOf / isEmpty 直接按值判断
 *   逻辑    and / or / not 短路
 *
 * 语义与 `engine/cond.ts` 的 `evalCondition` **逐条对齐**（见各分支注释），
 * 但不再受存储形态的限制。`Cond` 只服务于「flow 的 if → 存储 → z3」。
 */
export function evalCondAst(c: CondExpr, scope: EvalScope, read: FieldReader): boolean {
  switch (c.kind) {
    case "bool":
      return c.value;

    case "not":
      return !truthy(evalValue(c.inner, scope, read));

    case "and":
      /* 短路：与 evalCondition 的 `every` 一致 */
      for (const x of c.items) {
        if (!truthy(evalValue(x, scope, read))) return false;
      }
      return true;

    case "or":
      for (const x of c.items) {
        if (truthy(evalValue(x, scope, read))) return true;
      }
      return false;

    case "compare":
      return evalCompare(c, scope, read);

    case "isEmpty": {
      /*
       * 与 `OPS.isEmpty.eval` 完全一致：
       *   array  → 长度 0
       *   str    → 空串
       *   null   → 视为空（「没有内容」）
       *   其他   → false
       */
      const v = evalValue(c.left, scope, read);
      if (Array.isArray(v)) return v.length === 0;
      if (typeof v === "string") return v.length === 0;
      return v === null || v === undefined;
    }

    case "elementOf": {
      /* 与 `OPS.elementOf.eval` 一致：`x` 是否在某容器里 */
      const x = evalValue(c.left, scope, read);
      const right = c.right;
      if (isTuple(right)) {
        /* 字面量元组：逐个比（用严格相等，与 evalMembership 一致） */
        return right.some((item) => evalValue(item, scope, read) === x);
      }
      const container = evalValue(right, scope, read);
      if (!Array.isArray(container)) return false;
      return container.some((e) => e === x);
    }
  }
}

/**
 * 把一个值当作**布尔**看。
 *
 * `&&` / `||` / `!` 的操作数可以是任意表达式 —— `profileBasic(x).hasCity`
 * 是 `call`（投影出 bool），不是 `compare` 那种「条件节点」。
 * 早先这里直接递归 `evalCondAst`，对 `call` 落进 default 返回 `undefined`，
 * 于是 `!undefined === true`，`&&` 短路成 false。
 *
 * 只认 `true` 为真（与模板 `if` 的 `=== true` 一致），其余一律假。
 */
function truthy(v: unknown): boolean {
  return v === true;
}

/**
 * 比较两个值。
 *
 * ## 语义要点（与引擎一致）
 *
 * `null` 只参与 `eq` / `ne`，其余一律 false —— 因为 `null > 0` 没有意义。
 * 这比 JS 的隐式转换严格，避免 `"10" < "9"` 这类陷阱。
 */
function evalCompare(
  c: Extract<CondExpr, { kind: "compare" }>,
  scope: EvalScope,
  read: FieldReader,
): boolean {
  const l = evalValue(c.left, scope, read);
  const r = evalValue(c.right, scope, read);

  const lNull = l === null || l === undefined;
  const rNull = r === null || r === undefined;

  /* 判空：两种形态都按「有没有值」算 */
  if (c.op === "eq") return lNull ? rNull : rNull ? false : l === r;
  if (c.op === "ne") return lNull ? !rNull : rNull ? true : l !== r;

  /* 有序比较：任一侧为空 → false（与 evalLeaf 一致） */
  if (lNull || rNull) return false;

  switch (c.op) {
    case "gt": return (l as number) > (r as number);
    case "gte": return (l as number) >= (r as number);
    case "lt": return (l as number) < (r as number);
    case "lte": return (l as number) <= (r as number);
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
 * 模板里的调用只能是 **helper**（纯值变换）或语言内建函数。注册函数
 * （`kb.search`）会产生节点，在模板里调它是写错了 —— checker 已拦。
 *
 * 位置参数在 AST 里的名字是下标字符串（`"0"`、`"1"`），关键字参数是名字。
 * 模板里只会有位置参数，但排序比按数组顺序更稳妥。
 */
function evalCall(e: Extract<Expr, { kind: "call" }>, scope: EvalScope, read: FieldReader): unknown {
  const args = [...e.args]
    .sort((a, b) => Number(a.name) - Number(b.name))
    .map((a) => evalValue(a.value, scope, read));

  /* **内建函数**优先（`len` / `subsetOf`）—— 不走 helper 注册表 */
  const builtin = getBuiltinFn(e.fn);
  if (builtin) {
    const out = builtin.eval(args);
    if (e.project !== undefined) {
      return out === null || out === undefined
        ? undefined
        : (out as Record<string, unknown>)[e.project];
    }
    return out;
  }

  const fn = helperMap()[e.fn];
  if (!fn) return undefined;

  const out = fn(...args);

  /* 投影 `f(x).field` */
  if (e.project !== undefined) {
    return out === null || out === undefined ? undefined : (out as Record<string, unknown>)[e.project];
  }
  return out;
}

/** 解析 + 求值一段代码（给 `renderTemplate` 的 `evalExpr` 用）。 */
export function evalCode(code: string, scope: EvalScope, read: FieldReader): unknown {
  const parsed = parseExprCode(code);
  if (!parsed.expr) return undefined;
  return evalValue(parsed.expr, scope, read);
}

/* ══════════════ 编译期：表达式 → Cond（静态视图） ══════════════ */

/**
 * 把条件**表达式**翻译成 `Cond`，不追求值（编译期用）。
 *
 * ## 用途
 *
 * 语义检查（`checkCond`）需要 `Cond` 这种扁平的「字段 + 算子 + 字面量」
 * 视图才能逐条校验规则（可空守卫、enum 取值域、算子适用类型）。
 *
 * ## 与 `evalCondAst` 的区别
 *
 *   `evalCondAst`     运行期，**直接求值**，能处理任意表达式（`len(x) > 0`）
 *   `condAstToStaticCond`  编译期，只做静态视图，**装不下**非字段操作数 → null
 *
 * 返回 null = 「这个条件没有 `Cond` 形态」。调用方据此**跳过**语义检查 ——
 * 那类条件（函数调用、算术）的合法性由类型检查覆盖，不是这里的事。
 */
export function condAstToStaticCond(c: Expr): Cond | null {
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
      if (l.kind === "field" && isLiteralExpr(r)) {
        return {
          field: l.path,
          op: c.op,
          value: literalValueOf(r) as Literal,
          ...(l.nonNull ? { nonNull: true } : {}),
        } as Cond;
      }
      /* 字面量 vs 字段 */
      if (isLiteralExpr(l) && r.kind === "field") {
        return {
          field: r.path,
          op: flipOp(c.op),
          value: literalValueOf(l) as Literal,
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
      /* 含函数调用 / 算术 —— Cond 装不下 */
      return null;
    }

    case "isEmpty": {
      /* 左操作数只能是字段（字面量判空没有意义） */
      if (c.left.kind !== "field") return null;
      return {
        field: c.left.path,
        op: "isEmpty",
        ...(c.left.nonNull ? { nonNull: true } : {}),
      } as unknown as Cond;
    }

    case "elementOf": {
      const op = c.kind;
      const right = c.right;

      /* 容器是字面量元组 */
      if (isTuple(right)) {
        const raw = right.map((e) => (isLiteralExpr(e) ? literalValueOf(e) : undefined));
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
      const container = right.path;
      if (c.left.kind === "field") {
        return {
          field: container,
          op,
          otherField: c.left.path,
          ...(c.left.nonNull ? { nonNull: true } : {}),
        } as unknown as Cond;
      }
      if (isLiteralExpr(c.left)) {
        return { field: container, op, values: [literalValueOf(c.left) as Literal] } as unknown as Cond;
      }
      return null;
    }

    default:
      /* 值表达式不是条件 */
      return null;
  }
}

/**
 * `elementOf` 的右侧是元组还是字段。
 *
 * 不能直接用 `Array.isArray` —— 右侧类型是 `readonly Expr[] | FieldRef`，
 * 而 `Array.isArray` 的类型守卫只收窄 `any[]`，对 `readonly T[]` 不收窄。
 */
function isTuple(r: readonly Expr[] | { readonly path: string }): r is readonly Expr[] {
  return Array.isArray(r);
}

/** 比较符左右对调时算子要反转（与 lower.ts 的 flipOp 一致）。 */
function flipOp(op: "eq" | "ne" | "gt" | "gte" | "lt" | "lte"): "eq" | "ne" | "gt" | "gte" | "lt" | "lte" {
  switch (op) {
    case "eq": return "eq";
    case "ne": return "ne";
    case "gt": return "lt";
    case "gte": return "lte";
    case "lt": return "gt";
    case "lte": return "gte";
  }
}
