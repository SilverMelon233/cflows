/**
 * 条件表达式：算子表 + 求值 + z3 编码。
 *
 * **加一个算子只改这一处** —— 每个 op 在同一项里声明 `eval`（运行期）
 * 与 `encode`（z3）。分开写必然漂移：最容易出的事故是
 * 「运行期支持了，z3 忘了」，于是发布时证明的语义和运行时执行的不一致。
 *
 * 结构部分（all / any / not）是固定的，叶子算子从 OPS 派生。
 */

import { z } from "zod";
import { withRefId } from "./zod-introspect.js";

/*
 * 让 schema 具备 `.openapi({refId})`。递归 schema 要用它避免被
 * `zod-to-openapi` 无限展开 —— 见 `buildCondSchema` 的注释。
 *
 * 必须在模块加载时执行一次：`.openapi()` 在下面的 schema 定义处直接调用。
 */

export type Literal = string | number | boolean | null;

export type FieldValue = Literal | readonly Literal[];

export function isArrayValue(v: unknown): v is readonly Literal[] {
  return Array.isArray(v) && v.every(isLiteral);
}

export type OpArity = "value" | "values" | "none";

export interface Z3Like {
  readonly Or: (...a: unknown[]) => unknown;
  readonly And: (...a: unknown[]) => unknown;
  readonly Not: (a: unknown) => unknown;
  readonly Bool: { val: (b: boolean) => unknown };
}

export interface TermEncoder {
  literal(term: unknown, v: Literal): unknown;
  readonly isNumeric: boolean;
  /**
   * 字段是**整数**类型（而不是 float）。
   *
   * 有序比较的右值取舍不同：
   *   int  → 必须取整，否则 `a > 1.5` 编成 `a > 1.5`，而 a 是整数时
   *          `a = 2` 满足、`a = 1` 不满足 —— 与运行期 `1 > 1.5` 一致，
   *          其实取整反而**错**了。
   *   float → 精确保留小数。
   *
   * 所以判断依据是「字段是不是整数」，而不是「右值是不是整数」。
   */
  readonly isInteger: boolean;
  readonly member?: (v: Literal) => unknown;
  /**
   * 取「容器为空」的 SMT 布尔量（仅 set codec 存在）。
   *
   * ## 为什么需要它
   *
   * array 在 z3 里是 set codec（一组成员布尔），**没有「长度」概念**，
   * 也无法从成员推导「是否为空」—— 成员集可能只枚举了条件里出现过的值。
   *
   * 所以 `isEmpty` 用一个**独立的自由布尔**表示，并在成员创建时建立约束：
   *
   *     成员在 → 非空         ¬empty ∨ ¬member(m)
   *
   * 这个约束是**可靠的**：
   *   - 互斥：`isEmpty ∧ member(x)` 不可满足 ✓
   *   - 穷尽：`isEmpty ∨ member(x)` 不是重言式（x 可能有别的元素）→ 保守 ✓
   */
  readonly empty?: () => unknown;
}

export interface OpDef {
  readonly arity: OpArity;
  readonly on?: "scalar" | "set";
  /**
   * 这个算子的**被检查字段**（条件里的 `field`）允许的 FieldType kind。
   *
   * ## 为什么需要
   *
   * 不同算子的语义建立在不同类型的容器上，用错不会报错，而是**静默 false**
   * （实测：对数组字段用 `in` → 恒假；对 object 用 `in` → 恒假）。
   * 那是最难排查的一类 bug：定义能发布、运行期只是永远走另一个分支。
   *
   * 所以每个算子显式声明它接受什么。编译期比对，不符直接拒。
   *
   * 不填 = 不限（`eq` / `ne` / `gt` 这类通用比较）。
   */
  readonly fieldKinds?: readonly FieldKind[];
  /**
   * 当右值是**另一个字段**（`a > b`）时，右侧字段允许的 Kind。
   *
   * 有序比较只在数值之间有意义 —— str/enum 的下标比较不可靠（见 fieldKinds 注释）。
   */
  readonly otherKinds?: readonly FieldKind[];
  readonly accepts: (v: Literal) => boolean;
  readonly eval: (v: FieldValue, operand: Literal | readonly Literal[]) => boolean;
  readonly encode: (
    arg: { term: unknown; operand: Literal | readonly Literal[] },
    enc: TermEncoder,
    Z3: Z3Like,
  ) => unknown | null;
}

/** 字段类型的 kind（与 FieldType 的判别字段一致）。 */
export type FieldKind =
  | "str" | "int" | "float" | "bool" | "enum"
  | "array" | "object";

const anyLiteral = (_v: Literal): boolean => true;

const isNumber = (v: Literal): boolean => typeof v === "number";

export const OPS = {
  /*
   * ## null 是一个**可比较的字面量**
   *
   * 没有 is_null / is_not_null 这两个算子 —— `a == null` / `a != null`
   * 就是普通的相等比较。理由是它们本来就是同一个概念：
   *
   *   is_null(a)      ≡  a == null
   *   is_not_null(a)  ≡  a != null
   *
   * 多两个算子只让条件系统多一层间接，且容易忘记用它们。
   *
   * ## 有序比较（> >= < <=）必须显式排除 null
   *
   * `null > 0` 没有业务含义。所以对**可空字段**做有序比较时，编译器
   * 要求同一条件里先有 `a != null`（见 compile.ts 的 null-guard 检查）。
   * 这不改变运行期语义（null 参与 > 仍然得 false），而是强制作者
   * 把「这个分支在 a 为 null 时会怎样」想清楚。
   */

  eq: {
    arity: "value",
    /*
     * ## 只比较**标量**
     *
     * array / map / object 之间一律视为**不相等** —— 引擎不对复合值建模：
     *
     *   - 运行期曾是 `v === o`（引用比较），两个内容相同的数组也得 false，
     *     等于「永远不相等」，是静默错误
     *   - z3 里 array 是 set codec（没有 term）、object 没有 codec，
     *     根本无法编码「值相等」
     *
     * 与其给出不可靠的结果，不如编译期直接拒。需要判断数组内容时，
     *
     * ## 跨字段只允许数值
     *
     * str / enum 在 z3 里是「本字段字面量集合的下标」。两个字段的下标
     * 空间毫无关系，`a_term == b_term` 会得出荒谬结论 ——
     * 实测 `a=="zebra" and b=="apple"` 时 z3 认为 `a == b` 成立
     * （两者下标都是 0）。
     *
     * 同字段的 `a == "x"` 不受影响：两边用同一个 codec，下标空间一致。
     */
    fieldKinds: ["str", "int", "float", "bool", "enum"],
    otherKinds: ["int", "float"],
    accepts: anyLiteral,
    /* 普通相等 —— null === null 为真，与语言里的 `==` 完全一致 */
    eval: (v, o) => v === o,
    encode: ({ term, operand }, enc) => enc.literal(term, operand as Literal),
  },
  ne: {
    arity: "value",
    /* 同上：只比较标量，跨字段只允许数值 */
    fieldKinds: ["str", "int", "float", "bool", "enum"],
    otherKinds: ["int", "float"],
    accepts: anyLiteral,
    /* 普通不等 —— `null != "x"` 为真，与语言里的 `!=` 完全一致 */
    eval: (v, o) => v !== o,
    /*
     * `Not(term == X)` —— 不再额外排除 null。
     *
     * 旧实现编成 `And(¬null, ¬(term==X))`，那是「null 上一切比较都 false」
     * 时代的产物。现在 null 是普通可比较值，`a != "x"` 在 a 为 null 时
     * 应当为真（null ≠ "x"），所以只要取反相等即可。
     */
    encode: ({ term, operand }, enc, Z3) => {
      const t = enc.literal(term, operand as Literal);
      if (t === null) return null;
      return Z3.Not(t);
    },
  },
  gt: {
    arity: "value",
    /*
     * 有序比较**只允许数值**。
     *
     * str / enum 在 z3 里是「字面量下标」（Int），不是值本身 ——
     * 拿下标比大小毫无意义，而且会**静默给出错误的证明结果**
     * （实测：`a > b` 与 `a=="zebra" and b=="apple"` 被判互斥，
     *  而运行期两者能同时成立）。
     *
     * bool 没有序关系。
     */
    fieldKinds: ["int", "float"],
    otherKinds: ["int", "float"],
    accepts: isNumber,
    eval: (v, o) => typeof v === "number" && v > (o as number),
    /*
     * `a > v`：
     *   int  → a > v 等价于 a >= floor(v)+1，即 a > floor(v)
     *   但更简单准确的是：整数 a 满足 a > v  ⟺  a >= floor(v)+1
     *   这里用 a > floor(v)，对 v 非整数时等价（整数 a > 1.5 ⟺ a > 1）
     */
    encode: ({ term, operand }, enc) => {
      if (!enc.isNumeric) return null;
      const v = operand as number;
      const bound = enc.isInteger ? Math.floor(v) : v;
      return (term as { gt: (n: number) => unknown }).gt(bound);
    },
  },
  gte: {
    arity: "value",
    /*
     * 有序比较**只允许数值**。
     *
     * str / enum 在 z3 里是「字面量下标」（Int），不是值本身 ——
     * 拿下标比大小毫无意义，而且会**静默给出错误的证明结果**
     * （实测：`a > b` 与 `a=="zebra" and b=="apple"` 被判互斥，
     *  而运行期两者能同时成立）。
     *
     * bool 没有序关系。
     */
    fieldKinds: ["int", "float"],
    otherKinds: ["int", "float"],
    accepts: isNumber,
    eval: (v, o) => typeof v === "number" && v >= (o as number),
    encode: ({ term, operand }, enc) => {
      if (!enc.isNumeric) return null;
      const v = operand as number;
      const bound = enc.isInteger ? Math.ceil(v) : v;
      return (term as { ge: (n: number) => unknown }).ge(bound);
    },
  },
  lt: {
    arity: "value",
    /*
     * 有序比较**只允许数值**。
     *
     * str / enum 在 z3 里是「字面量下标」（Int），不是值本身 ——
     * 拿下标比大小毫无意义，而且会**静默给出错误的证明结果**
     * （实测：`a > b` 与 `a=="zebra" and b=="apple"` 被判互斥，
     *  而运行期两者能同时成立）。
     *
     * bool 没有序关系。
     */
    fieldKinds: ["int", "float"],
    otherKinds: ["int", "float"],
    accepts: isNumber,
    eval: (v, o) => typeof v === "number" && v < (o as number),
    encode: ({ term, operand }, enc) => {
      if (!enc.isNumeric) return null;
      const v = operand as number;
      const bound = enc.isInteger ? Math.ceil(v) : v;
      return (term as { lt: (n: number) => unknown }).lt(bound);
    },
  },
  lte: {
    arity: "value",
    /*
     * 有序比较**只允许数值**。
     *
     * str / enum 在 z3 里是「字面量下标」（Int），不是值本身 ——
     * 拿下标比大小毫无意义，而且会**静默给出错误的证明结果**
     * （实测：`a > b` 与 `a=="zebra" and b=="apple"` 被判互斥，
     *  而运行期两者能同时成立）。
     *
     * bool 没有序关系。
     */
    fieldKinds: ["int", "float"],
    otherKinds: ["int", "float"],
    accepts: isNumber,
    eval: (v, o) => typeof v === "number" && v <= (o as number),
    encode: ({ term, operand }, enc) => {
      if (!enc.isNumeric) return null;
      const v = operand as number;
      const bound = enc.isInteger ? Math.floor(v) : v;
      return (term as { le: (n: number) => unknown }).le(bound);
    },
  },
  /*
   * ── 集合成员关系：两个显式算子 ──
   *
   * ## field 的含义（Cond 的 field 只能是字段名）
   *
   *   elementOf    field = **容器**，operand = 要找的元素
   *
   * 表面语法是数学写法（元素在左），lower 时反过来填 field：
   *
   *   "a"  elementOf tags      →  {field:"tags", op:"elementOf", value:"a"}
   *   x    elementOf tags      →  {field:"tags", op:"elementOf", otherField:"x"}
   *
   * ## 只支持**标量**元素
   *
   * array / map / object 之间一律视为不相等（见 `eq` 的注释）：
   * 引擎不对复合值建模，`[[1,2]] elementOf matrix` 这类写法无法判别，
   * 编译器直接拒（`elementKinds`）。
   *
   * 所以「元素的类型」必须是标量。这条限制同时也让 z3 编码保持精确：
   * 标量 codec 有确定的值域，元素比较就是值相等。
   */

  /**
   * `elementOf` —— 集合成员关系。**两个方向共用这一个算子**，靠值的形态区分。
   *
   * ## 方向由 `v` 是不是数组决定，不需要类型系统参与
   *
   *   v 是数组（field 是容器）→ 容器含某元素
   *       {field:"tools", op:"elementOf", values:["case_strategy"]}
   *       语义：tools 里含 "case_strategy"
   *
   *   v 是标量（field 是元素）→ 元素属于集合
   *       {field:"planning.type", op:"elementOf", values:["学情学需类","异议类"]}
   *       语义：planning.type 是两者之一
   *
   * 这两者恰好互斥（一个字段要么是数组要么是标量），所以没有歧义。
   * 而且它们**本来就是同一件事**：`a ∈ B` 与 `B ∋ a`。
   *
   * ## 为什么不做「表面语法翻转」
   *
   * `.flow` 写 `"a" elementOf tags`（元素在左，数学写法），lower 时把
   * field 填成 tags、values 填成 ["a"] —— 也就是落到上面第一种形态。
   * 所以存储层不需要跟表面语法一致，也不需要为两个方向准备两个算子。
   *
   * ## 只支持标量元素
   *
   * array / map / object 之间一律视为不相等（见 eq 的注释），所以
   * 「容器里的元素」和「要找的值」都必须是标量。嵌套数组的成员关系
   * 由编译器拒绝。
   */
  elementOf: {
    arity: "values",
    fieldKinds: ["str", "int", "float", "bool", "enum", "array"],
    accepts: anyLiteral,
    eval: (v, o) => {
      const list = o as readonly Literal[];
      if (Array.isArray(v)) return list.some((x) => v.includes(x));
      if (typeof v === "object" || v === null) return false;
      return list.includes(v);
    },
    encode: ({ term, operand }, enc, Z3) => {
      const names = (Array.isArray(operand) ? operand : [operand]).filter(
        (x): x is Literal => x !== undefined,
      );

      /*
       * 容器形态（enc.member 存在，即 set codec）：
       * `Or(m ∈ container for m in names)`
       */
      if (enc.member) {
        const terms = names.map((n) => enc.member!(n)).filter((t) => t != null);
        return terms.length === 0 ? Z3.Bool.val(false) : Z3.Or(...terms);
      }

      /*
       * 元素形态（标量 codec）：`Or(x == v for v in names)`
       */
      const terms = names.map((v) => enc.literal(term, v)).filter((t) => t !== null);
      return terms.length === 0 ? Z3.Bool.val(false) : Z3.Or(...terms);
    },
  },

  /**
   * `x isEmpty` —— 容器为空（数组长度 0 / 字符串空串）。
   *
   * ## 为什么需要独立算子
   *
   * 判空有三种写法，只有这个能进 z3 证明：
   *
   *   `n = len(x); if n > 0`     可行，但要多一步赋值
   *   `x isEmpty`                可编码 —— 本算子
   *
   * ## z3 编码
   *
   * array 在 z3 里是 **set codec**（一组成员布尔）。「空」= 所有成员都为 false：
   *
   *     isEmpty(x)  ≡  ¬Or(member(x, m) for m in 已知成员)
   *
   * str 的 codec 是「字面量下标」，「空串」是其中一个具体下标（`""` 的槽），
   * 所以直接 `term == idx("")` 即可。
   *
   * ## 只支持 array / str
   *
   * object 的字段在编译期固定，不存在「空对象」这种运行期状态；
   * 数值/布尔没有「空」的概念。
   */
  isEmpty: {
    arity: "none",
    fieldKinds: ["array", "str"],
    accepts: () => true,
    eval: (v) => {
      if (Array.isArray(v)) return v.length === 0;
      if (typeof v === "string") return v.length === 0;
      /* null / undefined 视为空（「没有内容」） */
      return v === null || v === undefined;
    },
    encode: ({ term }, enc) => {
      /*
       * str：空串在 codec 里是**一个具体取值**（lits 里的 "" 槽）→ 直接比较。
       */
      if (enc.empty) return enc.empty();
      const emptyStr = enc.literal(term, "");
      return emptyStr;
    },
  },

} as const satisfies Record<string, OpDef>;

export function opDef(name: OpName): OpDef {
  return OPS[name] as OpDef;
}

export type OpName = keyof typeof OPS;

export const OP_NAMES = Object.keys(OPS) as OpName[];

export type Cond =
  | { readonly [K in OpName]: LeafCond<K> }[OpName]
  | LiteralLeftCond
  | { readonly all: readonly Cond[] }
  | { readonly any: readonly Cond[] }
  | { readonly not: Cond };

/**
 * 叶子条件。
 *
 * `nonNull: true` 是 `a!`（非空断言）的 lower 结果：
 *
 *     a! > 0     →  { field:"a", op:"gt", value:0, nonNull:true }
 *
 * 语义是「a 非 null **且** a > 0」，等价于 `a != null and a > 0`。
 * 但它不是独立的 and 包装，而是叶子上的一个标记 —— 这样编译器能直接
 * 检查「这个算子作用在非空值上」，不需要做条件树分析。
 *
 * **运行期语义**：a 为 null 时整个叶子判 false（不进入算子求值）。
 */
type LeafCond<K extends OpName> = {
  /** 字段名。字面量作左操作数时用 `literal` 而不是这个。 */
  readonly field: string;
  /** `a!` —— 断言该字段非 null。 */
  readonly nonNull?: boolean;
} & LeafOperand<K>;

/**
 * 左操作数是**字面量**的叶子条件。
 *
 * ## 为什么需要
 *
 * 有些算子天生「字面量在左、字段在右」：
 *
 *     "case_strategy" elementOf planning.tools
 *     3 elementOf nums
 *
 * 而 `Cond` 的 `field` 本来就是字段名。如果硬要把它写成 `field: ""case_strategy""`
 * 之类的字符串，就分不清「字段名叫这个」还是「字面量是这个」。
 *
 * 所以字面量左操作数走独立的 `literal` 键（值直接是 Literal），二者互斥。
 *
 * ## 消费者怎么读
 *
 * 不要直接访问 `.field` —— 用 `leftFieldOf(c)`（返回字段名或 null）。
 */
export type LiteralLeftCond = {
  readonly literal: Literal;
  readonly op: OpName;
  readonly values: readonly Literal[];
};

/** 右值是另一个字段时，也允许 `b!`。 */
export type OtherFieldOperand = { readonly otherField: string; readonly otherNonNull?: boolean };

type LeafOperand<K extends OpName> = (typeof OPS)[K]["arity"] extends "values"
  ? K extends "elementOf"
    ? /*
       * elementOf 是双向的，三种承载形态（见上方注释）：
       *   {field:容器, op, value:"a"}       左值是字面量
       *   {field:容器, op, otherField:"x"}  左值是字段
       *   {field:X,   op, values:[...]}     右侧是字面量元组
       * `arity` 只描述了最后一种，前两种同样合法 —— 类型必须表达出来。
       */
      | { readonly op: K; readonly values: readonly Literal[] }
      | { readonly op: K; readonly value: Literal }
      | ({ readonly op: K } & OtherFieldOperand)
    : { readonly op: K; readonly values: readonly Literal[] }
  : (typeof OPS)[K]["arity"] extends "none"
  ? /* 无右操作数（`isEmpty`）：只有 op + 可选的非空断言（在 LeafCond 上） */
    { readonly op: K }
  :
      | { readonly op: K; readonly value: Literal }
      /**
       * 右值是**另一个字段**（`a > b`）。
       *
       * 只允许数值类型且两边都非可空 —— z3 里 int/float 的 term 是值本身，
       * 直接比较是精确的；而 str/enum 的 term 是「下标」，跨字段比较毫无意义。
       * 约束由 compile.ts 检查，这里只负责承载。
       */
      | ({ readonly op: K } & OtherFieldOperand);

export function operandOf(c: {
  op: OpName;
  value?: Literal;
  values?: readonly Literal[];
}): Literal | readonly Literal[] {
  const arity = OPS[c.op].arity;
  return arity === "values" ? (c.values ?? []) : (c.value as Literal);
}

/** 右值字段是否带 `!`（非空断言）。 */
export function otherNonNullOf(c: Cond): boolean {
  if ("all" in c || "any" in c || "not" in c) return false;
  return (c as { otherNonNull?: boolean }).otherNonNull === true;
}

/**
 * 叶子的**字段名**（左操作数是字面量时返回 null）。
 *
 * 所有消费者都该用它而不是 `c.field` —— 后者在字面量形态下不存在。
 */
export function leftFieldOf(c: Cond): string | null {
  if ("all" in c || "any" in c || "not" in c) return null;
  return "field" in c ? (c as { field: string }).field : null;
}

/** 叶子的**字面量左操作数**（左操作数是字段时返回 undefined）。 */
export function leftLiteralOf(c: Cond): Literal | undefined {
  if ("all" in c || "any" in c || "not" in c) return undefined;
  return "literal" in c ? (c as { literal: Literal }).literal : undefined;
}

/** 条件的右值是不是「另一个字段」。 */
export function otherFieldOf(c: Cond): string | null {
  if ("all" in c || "any" in c || "not" in c) return null;
  return "otherField" in c ? (c as { otherField: string }).otherField : null;
}

export function oneOf(field: string, values: readonly Literal[]): Cond {
  return { field, op: "elementOf", values };
}

/**
 * 「字段取值不在这些值里」—— 生成的不是 `not_in` 算子，而是 `not(elementOf(...))`。
 *
 * 没有 `not_in`：取反统一用 `not`，理由见 `elementOf` 的注释（z3 上完全等价，
 * 且避免为每个算子维护一份会腐坏的对偶表）。
 */
export function noneOf(field: string, values: readonly Literal[]): Cond {
  return { not: { field, op: "elementOf", values } };
}

export function is(field: string, value: Literal): Cond {
  return { field, op: "eq", value };
}

export function isNot(field: string, value: Literal): Cond {
  return { field, op: "ne", value };
}

export function fieldsIn(c: Cond, into: Set<string> = new Set()): Set<string> {
  if ("all" in c) {
    for (const x of c.all) fieldsIn(x, into);
  } else if ("any" in c) {
    for (const x of c.any) fieldsIn(x, into);
  } else if ("not" in c) {
    fieldsIn(c.not, into);
  } else {
    /* 左操作数可能是字面量（此时没有字段引用） */
    const f = leftFieldOf(c);
    if (f !== null) into.add(f);
  }
  return into;
}

export function literalsIn(c: Cond): Literal[] {
  if ("all" in c) return c.all.flatMap(literalsIn);
  if ("any" in c) return c.any.flatMap(literalsIn);
  if ("not" in c) return literalsIn(c.not);

  const operand = operandOf(c);
  const list = Array.isArray(operand) ? operand : [operand];

  return list.flatMap((v) => (typeof v === "number" ? [v, v - 1, v + 1] : [v]));
}

export function isLiteral(v: unknown): v is Literal {
  return v === null || typeof v === "string" || typeof v === "number" || typeof v === "boolean";
}

export function evalCondition(c: Cond, read: (field: string) => unknown): boolean {
  if ("all" in c) return c.all.every((x) => evalCondition(x, read));
  if ("any" in c) return c.any.some((x) => evalCondition(x, read));
  if ("not" in c) return !evalCondition(c.not, read);

  /*
   * 缺失（undefined）与 null 统一成 null。
   *
   * 于是 `a == null` 能命中「字段不在 world 里」—— 那正是业务上最常见的
   * 「没有值」。其余无法当字面量处理的值（对象等）仍然直接判 false。
   */
  /*
   * 左操作数可能是**字面量**（`"a" elementOf tags` 这种写法）。
   *
   * 这时不读 world，直接用那个字面量当 v。语义上等价于
   * 「往集合里查一个常量」，与字段形态走同一条求值路径。
   */
  const leftLit = leftLiteralOf(c);
  const raw = leftLit !== undefined ? leftLit : read((c as { field: string }).field);
  const v = raw === undefined ? null : raw;

  /*
   * `a!` —— 非空断言。运行期语义：值为 null 时整个叶子判 false。
   *
   * 与「显式写 a != null and ...」等价，但它是编译器能直接看到的标记，
   * 所以不需要做条件树分析来判断「这个算子是否安全用在可空值上」。
   */
  if ((c as { nonNull?: boolean }).nonNull === true && v === null) return false;

  /*
   * 右值是**字段**（`a > b`）：两边都按字面量取值后比较。
   *
   * 与字面量比较走同一条路径 —— 只要两边都是 Literal/数组即可。
   * null 参与时：有序比较天然为 false（accepts 拦），eq/ne 按值比较。
   */
  const other = otherFieldOf(c);
  if (other !== null) {
    const rawOther = read(other);
    const o = rawOther === undefined ? null : rawOther;
    /* 右值也带 `!` 时同样要求非空 */
    if (otherNonNullOf(c) && o === null) return false;

    /*
     * ## 集合算子：右侧是**容器**，不是同位的值
     *
     *   x elementOf container   → container 里任一元素 == x
     *
     * 不能套用 evalLeaf（它把右值当单值比较）。
     * `subsetOf` 已降级为内建函数（见 builtin-fns）。
     */
    if (c.op === "elementOf") return evalMembership(v, o);

    if (!isLiteral(v) && !isArrayValue(v)) return false;
    if (!isLiteral(o) && !isArrayValue(o)) return false;
    return evalLeaf(c, v as FieldValue, o as Literal);
  }

  /*
   * ## `eq/ne` 与 null 比较：对**任意值类型**都有意义
   *
   * `x == null` / `x != null` 问的是「有没有值」，与 x 是标量、数组还是
   * 对象无关。下面的 guard 会把对象/数组/map 全判 false —— 那对有序比较
   * 是对的（对象没有大小），但对判空是错的：
   *
   *     course 是个对象 → course != null 应当为 true
   *
   * 所以判空在 guard **之前**处理。注意 `undefined` 已在上面归一成 null。
   */
  if ((c.op === "eq" || c.op === "ne") && !("values" in c) && (c as { value?: unknown }).value === null) {
    const isNull = v === null;
    return c.op === "eq" ? isNull : !isNull;
  }

  if (!isLiteral(v) && !isArrayValue(v)) return false;
  return evalAt(c, v as FieldValue);
}

export function evalAt(c: Cond, v: FieldValue): boolean {
  if ("all" in c) return c.all.every((x) => evalAt(x, v));
  if ("any" in c) return c.any.some((x) => evalAt(x, v));

  /* `not` 就是布尔取反 —— null 是普通可比较值，不再有特例 */
  if ("not" in c) return !evalAt(c.not, v);

  return evalLeaf(c, v, operandOf(c) as Literal | readonly Literal[]);
}

/**
 * 成员关系：`x in container`。
 *
 *   array → 任一元素严格等于 x
 *   map   → 键里有 String(x)
 *   其他  → false（容器类型不对，编译期已拦）
 */
function evalMembership(x: unknown, container: unknown): boolean {
  if (Array.isArray(container)) {
    return container.some((item) => item === x);
  }
  if (container !== null && typeof container === "object") {
    return Object.prototype.hasOwnProperty.call(container, String(x));
  }
  return false;
}

/** 用给定右值求值一个叶子条件。 */
function evalLeaf(
  c: Cond,
  v: FieldValue,
  operand: Literal | readonly Literal[],
): boolean {
  if ("all" in c || "any" in c || "not" in c) return false;

  const def = opDef(c.op);

  /*
   * **null 现在是一个普通可比较值**，不再短路。
   *
   *   eq null   → 值为 null（含字段缺失，已在 evalCondition 归一）
   *   ne null   → 值不是 null
   *   ne "x"    → 值为 null 时也为真（null ≠ "x"）
   *
   * 有序比较（> >= < <=）在 null 上仍得 false —— 那是 `accepts`
   * 的数值检查拦住的（null 不是 number），与「null 短路」无关。
   * 但编译器会要求可空字段做有序比较前先排除 null，见 compile.ts。
   */

  /*
   * **一元算子**（`arity: "none"`，目前只有 `isEmpty`）没有右操作数。
   *
   * 它不能走下面的 `accepts` 校验 —— 那里会拿到 `operand === undefined`，
   * 而 `accepts(undefined)` 恒 false，导致条件永远判假（实测踩过：
   * `input.tags isEmpty` 无论数组空不空都走 else）。
   *
   * 直接调用 `eval`，右值传 `null`（算子不读它）。
   */
  if (def.arity === "none") return def.eval(v, null);

  /*
   * `on: "set"` 的算子要求 v 是数组；其余算子要求 v 是标量。
   *
   * 但 `elementOf` 是**双向**的（容器形态 v 是数组、元素形态 v 是标量），
   * 所以它不声明 `on`，也不受这条约束 —— 由它自己的 eval 处理。
   */
  if (def.on !== undefined || c.op !== "elementOf") {
    const wantSet = def.on === "set";
    if (wantSet !== isArrayValue(v)) return false;
  }

  const list = Array.isArray(operand) ? operand : [operand];
  if (!list.every(def.accepts)) return false;

  return def.eval(v, operand as Literal | readonly Literal[]);
}

export const CondSchema: z.ZodType<Cond> = buildCondSchema();

function buildCondSchema(): z.ZodType<Cond> {
  const LiteralSchema = z.union([z.string(), z.number(), z.boolean(), z.null()]);

  const leaf = OP_NAMES.map((name) => {
    const def = OPS[name];

    /*
     * `arity: "none"`（目前只有 `isEmpty`）**没有右操作数** ——
     * 形如 `{ field: "tags", op: "isEmpty" }`。
     *
     * 它不能套用下面的 `value/otherField` 形状：那个 refine 要求二者
     * 至少有一个，而无右值的算子永远满足不了它（会把合法条件判成非法）。
     */
    if (def.arity === "none") {
      return z.object({
        field: z.string(),
        op: z.literal(name),
        nonNull: z.boolean().optional(),
      });
    }

    const shape =
      def.arity === "values"
        ? { field: z.string(), op: z.literal(name), values: z.array(LiteralSchema) }
        : {
            field: z.string(),
            op: z.literal(name),
            value: LiteralSchema.optional(),
            /* `a > b`：字段对字段。数值类型专属，约束在 compile.ts */
            otherField: z.string().optional(),
            /* `a!` / `b!`：非空断言 */
            nonNull: z.boolean().optional(),
            otherNonNull: z.boolean().optional(),
          };
    if (def.arity === "values") return z.object(shape);
    const leafObj = z.object(shape);
    return leafObj.refine(
      (o: Record<string, unknown>) => o["value"] !== undefined || o["otherField"] !== undefined,
      { message: "条件必须有 value 或 otherField" },
    );
  });

  /*
   * 左操作数是**字面量**的形态（`"a" elementOf tags`）。
   *
   * 只有 `arity: "values"` 的算子需要（每个成员作为一个 values 元素）。
   */
  const literalLeft = z.object({
    literal: LiteralSchema,
    op: z.enum(OP_NAMES.filter((n) => OPS[n].arity === "values") as [never, ...never[]]),
    values: z.array(LiteralSchema),
  });

  /*
   * 从运行时数组拼一个递归判别联合 schema —— zod 的 `z.union` 要求
   * 编译期已知的非空元组，而 `leaf` 是按 OP_NAMES 动态 map 出来的，
   * 静态类型无法表达。这里收敛为**一处**精确 cast（`z.ZodTypeAny`），
   * 而不是散落的 `as never`。
   */
  const Cond: z.ZodType<Cond> = z.lazy(() =>
    z.union([
      ...leaf,
      literalLeft,
      z.object({ all: z.array(Cond) }),
      z.object({ any: z.array(Cond) }),
      z.object({ not: Cond }),
    ] as unknown as [z.ZodTypeAny, z.ZodTypeAny, ...z.ZodTypeAny[]]),
  ) as unknown as z.ZodType<Cond>;

  /*
   * 加 refId —— `Cond` 是递归的（all/any 里又是 Cond），
   * 直接交给 `zod-to-openapi` 会无限展开直到爆栈。
   *
   * 加 refId 后文档里生成 `$ref: "#/components/schemas/Cond"`，
   * 只展开一次，递归处直接引用。
   *
   * 注意签名是 `openapi(refId, metadata?)`，**没有** `{refId}` 这个键 ——
   * 写成 `.openapi("Cond", { refId: "Cond" })` 会踩 TS2769。
   */
  /*
   * 给递归 schema 挂 refId。
   *
   * ## 为什么必须
   *
   * `Cond` 是递归的（`all`/`any` 里又是 `Cond`）。交给 `zod-to-openapi`
   * 时会无限内联展开 → `Maximum call stack size exceeded`，整个
   * `/docs/openapi.json` 返回 500。
   *
   * 加 refId 后生成 `$ref: "#/components/schemas/Cond"`，递归处只引用。
   *
   * ## 为什么用 try
   *
   * cflows **不依赖** OpenAPI 框架 —— `.openapi()` 是调用方通过
   * `extendZodWithOpenApi(z)` 挂到 zod 原型上的。若调用方没挂，
   * 该方法不存在，这里就退回纯 schema（与 `FieldTypeSchema` 的策略一致：
   * 「需要挂载的调用方自己包一层」）。
   *
   * 反过来，若调用方挂了，这里自动带 refId，不需要它再包一层 ——
   * 早先只写了注释没写代码，导致 `StoredFlowSchema` 带着裸递归的
   * `Cond` 进 OpenAPI 生成，直接爆栈。
   */
  return withRefId(Cond, "Cond");
}