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

import { getBuiltinFn, compareScalarKeys } from "@silvermelon233/cflows-schema";
import { helperMap } from "@silvermelon233/cflows-helpers";
import { parseExprCode } from "./parser.js";
import { getArrayFn, ELEM_ALIAS } from "./array-fns.js";
import { isBoolExpr, type CondExpr, type Expr } from "./ast.js";

/* ══════════════ 作用域 ══════════════ */

/** 模板作用域：局部变量名 → 值（`for` / `with` 各加一层）。 */
export type EvalScope = Readonly<Record<string, unknown>>;

/** 字段读取器：给完整路径，返回 world 里的值。 */
export type FieldReader = (path: string) => unknown;

/**
 * 数组函数在求值每个元素时，把当前元素绑到 scope 的这个**保留键**上，
 * `ProjExpr`（`.field`）从这里读。用不可达名字避免与用户变量冲突。
 */
export const ELEM_SCOPE_KEY = "__cflows_elem__";

/* ══════════════ 值表达式 ══════════════ */

/**
 * Python 式**真值**：null / false / 0 / 空串 / 空数组 → falsy，其余 truthy。
 * 只在**值位置**的 `!` 用；`if` 条件里的 `!` 是严格 bool 取反（见 evalCondAst）。
 */
export function pyTruthy(v: unknown): boolean {
  if (v === null || v === undefined) return false;
  if (v === false || v === 0 || v === "") return false;
  if (Array.isArray(v) && v.length === 0) return false;
  return true;
}

/** 求值一个值表达式（条件形态也支持，插值出 bool 是合法的）。 */
export function evalValue(e: Expr | CondExpr, scope: EvalScope, read: FieldReader): unknown {
  if (e.kind === "bool") return e.value; /* 值与条件两种形态结果相同 */
  /*
   * **值位置的 `!` = Python 真值取反**（`y = !x`：x 为 null/false/0/""/[] 得 true）。
   * 与 `if !x` 的严格 bool 取反是两套语义 —— 通用语句更宽松、条件更严格。
   */
  if (e.kind === "not") {
    if (e.inner.kind === "field" && e.inner.nonNull) {
      /* `!x!` 在值位置也按「非空且为 false」——与条件一致 */
      const v = evalField(e.inner.path, scope, read);
      return v !== null && v !== undefined && v === false;
    }
    return !pyTruthy(evalValue(e.inner, scope, read));
  }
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

    case "proj": {
      /* `.field` —— 当前元素（数组函数绑到 scope 的保留键）取该字段 */
      const elem = scope[ELEM_SCOPE_KEY];
      if (elem === null || elem === undefined || typeof elem !== "object") return undefined;
      return (elem as Record<string, unknown>)[e.field] ?? null;
    }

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

    case "not": {
      /*
       * `!x!`（对带 nonNull 的裸 bool 取反）= x != null ∧ x == false，
       * 与 lower 产出的 Cond 及 z3 一致。null 时结果为 false（不是 !null）。
       */
      if (c.inner.kind === "field" && c.inner.nonNull) {
        const v = evalField(c.inner.path, scope, read);
        return v !== null && v !== undefined && v === false;
      }
      return !truthy(evalValue(c.inner, scope, read));
    }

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

  /*
   * 有序比较按**实际类型**分派（此前一律 `as number`，导致字符串比较
   * 被强转成 NaN、静默算错）：
   *
   *   number × number  → 数值比较
   *   string × string  → 字典序（code-unit 顺序，与 JS `<` 一致）
   *   其它组合         → false（bool/array/object 无序；混合类型由编译期拒绝，
   *                      这里只做运行期兜底，不抛异常）
   */
  const bothNum = typeof l === "number" && typeof r === "number";
  const bothStr = typeof l === "string" && typeof r === "string";
  if (bothNum) {
    switch (c.op) {
      case "gt": return l > r;
      case "gte": return l >= r;
      case "lt": return l < r;
      case "lte": return l <= r;
    }
  }
  if (bothStr) {
    switch (c.op) {
      case "gt": return l > r;
      case "gte": return l >= r;
      case "lt": return l < r;
      case "lte": return l <= r;
    }
  }
  return false;
}


/** 字段名 → 值。局部变量优先，其次 world 字段。 */
function evalField(path: string, scope: EvalScope, read: FieldReader): unknown {
  const head = path.split(".")[0]!;
  if (head in scope) {
    const rest = path.slice(head.length);
    const v = rest ? walkPath(scope[head], rest) : scope[head];
    return v === undefined ? null : v;
  }
  /*
   * 元素别名 `it`（数组函数的谓词/投影里引用当前元素自身）。
   * 只在数组函数求值期间存在 `ELEM_SCOPE_KEY` —— 出了那层就是普通字段名。
   * `it.field` 与 `.field` 等价；`it` 单独出现即元素本身（标量数组也能用）。
   */
  if (head === ELEM_ALIAS && ELEM_SCOPE_KEY in scope) {
    const rest = path.slice(head.length);
    const v = rest ? walkPath(scope[ELEM_SCOPE_KEY], rest) : scope[ELEM_SCOPE_KEY];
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

  /* **数组高阶函数**优先（map/filter/sortBy/count/findFirst/findIndex）——
   * 它们要对每个元素重新求值子表达式，不能走「先求值实参」的普通路径 */
  if (getArrayFn(e.fn)) return evalArrayFn(e, scope, read);

  /* **内建函数**优先（`len` / `subsetOf`）—— 不走 helper 注册表 */
  const builtin = getBuiltinFn(e.fn);
  if (builtin) return applyProject(builtin.eval(args), e.project);

  const fn = helperMap()[e.fn];
  if (!fn) return undefined;

  return applyProject(fn(...args), e.project);
}

/**
 * 取调用结果上的字段（`last(plans).endTime`）。
 *
 * 以前 `last(x).field` 渲染成 `[object Object]`：内建/helper 分支求值后
 * **直接返回整个对象**，忽略了 `e.project`。现在统一在这里取字段。
 */
function applyProject(out: unknown, project: string | undefined): unknown {
  if (project === undefined) return out;
  return out === null || out === undefined ? undefined : (out as Record<string, unknown>)[project];
}

/**
 * 数组高阶函数求值。
 *
 * 第 0 参是数组；第 1 参是「谓词 / 投影」表达式，对**每个元素**重新求值
 * —— 求值时把元素绑到 `scope[ELEM_SCOPE_KEY]`，`.field` 从这里取。
 */
function evalArrayFn(
  e: Extract<Expr, { kind: "call" }>,
  scope: EvalScope,
  read: FieldReader,
): unknown {
  /* 按位置取第 0、1 个实参（数组函数都是两个位置参数） */
  const sorted = [...e.args].sort((a, b) => Number(a.name) - Number(b.name));
  const arrExpr = sorted[0]?.value;
  const subExpr = sorted[1]?.value;
  const arr = arrExpr ? evalValue(arrExpr, scope, read) : undefined;
  if (!Array.isArray(arr) || !subExpr) return undefined;

  /* 对每个元素：绑到保留键后求值子表达式 */
  const withElem = (el: unknown, fn: (scope: EvalScope) => unknown): unknown => {
    const inner = { ...scope, [ELEM_SCOPE_KEY]: el };
    return fn(inner);
  };
  const evalSub = (el: unknown): unknown => withElem(el, (s) => evalValue(subExpr, s, read));
  /**
   * 谓词真值：与模板 `if` 一致，只认 `=== true`。
   *
   * `evalCondAst` 吃 CondExpr（`Expr` 里可作条件的子集），而 `subExpr` 是
   * 通用 `Expr`。用类型守卫收窄而不是 `as never` —— 守卫保证只有条件形态
   * 才走条件求值，其余退化成真值判断（与 `evalValue` 的 `!` 口径一致）。
   */
  const pred = (el: unknown): boolean =>
    withElem(el, (s) => {
      if (isBoolExpr(subExpr)) return evalCondAst(subExpr, s, read) === true;
      return pyTruthy(evalValue(subExpr, s, read));
    }) === true;

  switch (e.fn) {
    case "map":
      return arr.map((el) => evalSub(el));
    case "filter":
      return arr.filter((el) => pred(el));
    case "count":
      return arr.filter((el) => pred(el)).length;
    case "findFirst":
      return arr.find((el) => pred(el)) ?? null;
    case "findIndex":
      /* 找不到返回 -1（与 Python list.index 的约定一致：下标从 0 起） */
      return arr.findIndex((el) => pred(el));
    case "sortBy": {
      /*
       * 按 `.field` 的值排序。取每个元素的键，用「两键比较」排序：
       * 都是数字 → 数值比；都是字符串 → 字典序；其余保持原序（稳定）。
       */
      const keyed = arr.map((el) => ({ el, key: evalSub(el) }));
      keyed.sort((a, b) => compareScalarKeys(a.key, b.key));
      return keyed.map((x) => x.el);
    }
    default:
      return undefined;
  }
}



/** 解析 + 求值一段代码（给 `renderTemplate` 的 `evalExpr` 用）。 */
export function evalCode(code: string, scope: EvalScope, read: FieldReader): unknown {
  const parsed = parseExprCode(code);
  if (parsed.isErr()) return undefined;
  return evalValue(parsed.value, scope, read);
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
