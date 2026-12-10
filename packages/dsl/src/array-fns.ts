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
  /** 人读文档（编辑器参考面板用）。 */
  readonly doc: {
    readonly summary: string;
    readonly params: readonly { readonly name: string; readonly type: string }[];
    readonly returns: string;
  };
}

export const ARRAY_FNS: readonly ArrayFn[] = [
  {
    name: "map",
    arity: 2,
    second: "key",
    doc: {
      summary: "把数组每个元素投影成新值（.field / it）",
      params: [
        { name: "xs", type: "array<T>" },
        { name: "proj", type: "投影（.field 或 it）" },
      ],
      returns: "array<U>",
    },
  },
  {
    name: "filter",
    arity: 2,
    second: "predicate",
    doc: {
      summary: "按谓词过滤数组（保留满足条件的元素）",
      params: [
        { name: "xs", type: "array<T>" },
        { name: "pred", type: "布尔谓词（.field op v / it op v）" },
      ],
      returns: "array<T>",
    },
  },
  {
    name: "sortBy",
    arity: 2,
    second: "key",
    doc: {
      summary: "按字段投影排序（object 数组）",
      params: [
        { name: "xs", type: "array<object>" },
        { name: "key", type: "投影（.field）" },
      ],
      returns: "array<object>",
    },
  },
  {
    name: "count",
    arity: 2,
    second: "predicate",
    doc: {
      summary: "数满足谓词的元素个数",
      params: [
        { name: "xs", type: "array<T>" },
        { name: "pred", type: "布尔谓词" },
      ],
      returns: "int",
    },
  },
  {
    name: "findFirst",
    arity: 2,
    second: "predicate",
    doc: {
      summary: "第一个满足谓词的元素（找不到返回 null）",
      params: [
        { name: "xs", type: "array<T>" },
        { name: "pred", type: "布尔谓词" },
      ],
      returns: "T?",
    },
  },
  {
    name: "findIndex",
    arity: 2,
    second: "predicate",
    doc: {
      summary: "第一个满足谓词的元素下标（找不到返回 -1）",
      params: [
        { name: "xs", type: "array<T>" },
        { name: "pred", type: "布尔谓词" },
      ],
      returns: "int",
    },
  },
];

/**
 * 元素别名 —— 数组函数的谓词/投影里引用「当前元素自身」。
 *
 * 与 `.field` 投影互补：
 *
 *   `.field`  只对 **object 元素**有意义（取某字段）
 *   `it`      任意元素，**标量数组**也能用（`filter(xs, it != "")`）；
 *             `it.field` 等价于 `.field`
 *
 * 选 `it` 而不是裸 `.`：`.` 已经是投影前缀，单独一个 `.` 既难读又
 * 容易和「路径分隔」混淆。`it` 是直观且不冲突的保留标识符。
 *
 * 作用域只限数组函数的第 2 参（谓词/投影）—— 出了那层，`it` 就是
 * 普通字段引用（未声明就报未知字段）。
 */
export const ELEM_ALIAS = "it";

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

/** 判断一个字段路径是否是元素别名引用（`it` 或 `it.field...`）。 */
export function isElemAliasField(path: string): boolean {
  const head = path.split(".")[0];
  return head === ELEM_ALIAS;
}

/**
 * 收集表达式里所有 `it.field`（元素别名取字段）的**字段名**（去重）。
 *
 * `it` 单独出现（标量数组的元素自身）不算「取字段」，不收。
 */
export function collectElemAliasFields(e: Expr): string[] {
  const out = new Set<string>();
  const walk = (n: unknown): void => {
    if (!n || typeof n !== "object") return;
    const o = n as { kind?: string; path?: unknown; [k: string]: unknown };
    if (o.kind === "field" && typeof o.path === "string") {
      const segs = o.path.split(".");
      if (segs[0] === ELEM_ALIAS && segs.length > 1) out.add(segs[1]!);
    }
    for (const v of Object.values(o)) {
      if (Array.isArray(v)) for (const x of v) walk(x);
      else if (v && typeof v === "object") walk(v);
    }
  };
  walk(e);
  return [...out];
}
