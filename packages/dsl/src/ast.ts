/**
 * `.flow` 语言的抽象语法树。
 *
 * ## 设计原则
 *
 * AST **只描述语法结构**，不做类型检查、不做 lowering。那些是后续步骤：
 *
 *     lexer → tokens → parser → AST → checker → lower → StoredFlow
 *
 * 所以这里的节点不带 FieldType —— 类型信息在 checker 阶段挂上去
 * （用单独的 map，而不是往 AST 里塞可变字段）。
 *
 * ## 位置信息
 *
 * 每个节点都带 `pos`。`.flow` 相对 YAML 的核心收益之一就是**报错能指到行**
 * （YAML 只能指到节点 id）。所以位置不算可选项。
 */

import type { FieldType } from "@silvermelon233/cflows-schema";

/** 源码位置（1-based）。 */
export interface Pos {
  readonly line: number;
  readonly column: number;
  /** 结束位置（可选，用于高亮）。 */
  readonly endLine?: number;
  readonly endColumn?: number;
}

/** 带位置的基础节点。 */
interface Node {
  readonly pos: Pos;
}

/* ══════════════ 类型表达式 ══════════════ */

/**
 * 类型**语法**（parser 产出）。
 *
 * 与运行时 `FieldType` 的区别：这里还没有解析出 enum 的 values、
 * 也没有把 `T?` 折进 nullish —— 那些是 checker 的事。
 *
 * 实际上这两者形状已经足够接近，所以直接复用 `FieldType` 的判别结构，
 * 只是 `enum` 的 values 在这里已知（语法层就能确定），`nullish` 直接置位。
 */
export type TypeExpr = FieldType;

/* ══════════════ 表达式 ══════════════ */

/**
 * 值表达式 —— 只出现在**赋值右侧**与**条件右侧**。
 *
 * ## 为什么没有算术
 *
 * `.flow` 不做计算（那是 function / helper 的职责）。所以表达式只有：
 *
 *   字面量       "x" / 1 / true / null / []
 *   字段引用     request.history / planning.type
 *   函数调用     kb.search(tags=..., ...)
 *   template     prompt `...`
 *   数组字面量   [a, b, c]
 *   对象字面量   {a: 1, b: "x"}
 */
export type Expr =
  | StringLit
  | NumberLit
  | BoolLit
  | NullLit
  | ArrayLit
  | ObjectLit
  | FieldRef
  | CallExpr
  | TemplateExpr
  | ArithExpr
  | ConcatExpr
  | IndexExpr
  | SliceExpr
  | AttrExpr;

/**
 * 算术运算：`a + b`、`a - b`、`a * b`、`a / b`、`a ** b`。
 *
 * ## 为什么值表达式里需要它
 *
 * 模板和 `.flow` 里都有「差一」的场景：
 *
 *   `${i + 1}`          数组下标从 1 开始
 *   `${a ** 2}`         乘方
 *
 * 之前靠 helper（`inc`）绕，但那是把算术藏进字符串拼接，
 * 表达不了 `(a + b) * c` 这类组合。
 *
 * ## 类型规则
 *
 * 运算结果恒为**数值**。操作数必须是 `int` / `float`（或可转成数字的
 * 字面量）；`str` / `bool` / `null` / 容器一律编译期报错 —— 与
 * `a > b` 只认数值的规则一致。
 */
export interface ArithExpr extends Node {
  readonly kind: "arith";
  readonly op: "+" | "-" | "*" | "/" | "**" | "//" | "%";
  readonly left: Expr;
  readonly right: Expr;
}

/**
 * 拼接：`<>`（字符串）/ `++`（数组）。
 *
 * ## 为什么不用 `+`
 *
 * `+` 同时做数字加法与字符串拼接，是靠**运行时类型**决定语义的 ——
 * `"a" + 1` 到底是报错还是 `"a1"`，静态不可知。本项目拒绝隐式转换，
 * 所以按 OCaml / Elixir 的做法：**类型不同就用不同符号**。
 *
 * ## 两条规则
 *
 *   `str   <> str   ` → str       两侧必须都是字符串
 *   `array<T> ++ array<T>` → array<T>  两侧元素类型必须**完全一致**
 *
 * 其余组合（`str <> array`、`array<int> ++ array<str>`）编译期报错。
 */
/**
 * 数组索引：`arr[1]`、`arr[-1]`、`arr[i]`。
 *
 * ## 类型：`T?`
 *
 * 索引**永远可能取不到**（越界、`arr` 是 null），所以结果类型是
 * `T?`（可空）。用之前必须判空，或者用 `!` 断言：
 *
 *   if arr[0] != null { ${arr[0]} }
 *
 * ## 越界与 null
 *
 * 运行期越界、下标非整数、`arr` 为 null → 返回 **null**（不是空数组）。
 * 那样 `arr[0] != null` 的判断才有一致的含义。
 */
export interface IndexExpr extends Node {
  readonly kind: "index";
  /** 被索引的数组。 */
  readonly target: Expr;
  /** 下标表达式（可为负数，-1 表示最后一个）。 */
  readonly index: Expr;
}

/**
 * 在任意表达式结果上取字段：`students[0].nickname`。
 *
 * 与 `FieldRef` 的区别：`FieldRef` 是**从 world 根开始的路径**，
 * 而 `AttrExpr` 是在**已求值的结果**上取字段。
 *
 * 类型：`T?` —— 中间任何一步是 null 就取不到。
 */
export interface AttrExpr extends Node {
  readonly kind: "attr";
  readonly target: Expr;
  readonly field: string;
}

/**
 * 数组切片：`arr[1:-1]`、`arr[:2]`、`arr[1:]`。
 *
 * ## 类型：`array<T>`（**非可空**）
 *
 * 切片永远返回数组 —— 越界、空范围、`arr` 为 null 都返回 `[]`。
 * 所以切片结果可以直接 `for` 遍历，不需要判空。
 *
 * ## 只支持 array
 *
 * map 没有「顺序」概念，`map[1:3]` 没有意义 —— 编译期报错。
 */
export interface SliceExpr extends Node {
  readonly kind: "slice";
  readonly target: Expr;
  /** 起始下标（含）；省略表示从头。 */
  readonly start?: Expr;
  /** 结束下标（**不含**）；省略表示到末尾。 */
  readonly end?: Expr;
}

export interface ConcatExpr extends Node {
  readonly kind: "concat";
  /** `<>` 字符串拼接；`++` 数组拼接。 */
  readonly op: "<>" | "++";
  readonly left: Expr;
  readonly right: Expr;
}

export interface StringLit extends Node {
  readonly kind: "string";
  readonly value: string;
}

export interface NumberLit extends Node {
  readonly kind: "number";
  readonly value: number;
}

export interface BoolLit extends Node {
  readonly kind: "bool";
  readonly value: boolean;
}

export interface NullLit extends Node {
  readonly kind: "null";
}

export interface ArrayLit extends Node {
  readonly kind: "array";
  readonly items: readonly Expr[];
}

export interface ObjectLit extends Node {
  readonly kind: "object";
  readonly fields: readonly { readonly key: string; readonly value: Expr; readonly pos: Pos }[];
}

/** 字段引用：`input.history.messages` / `planning`。 */
export interface FieldRef extends Node {
  readonly kind: "field";
  /** 完整路径（已按 `.` 拆开拼接过的规范形式）。 */
  readonly path: string;
  /** 可空断言 `path!`。 */
  readonly nonNull: boolean;
}

/** 函数 / helper 调用。`to` 是可选的目标（`f(...).k`）。 */
export interface CallExpr extends Node {
  readonly kind: "call";
  readonly fn: string;
  /** 关键字参数：`kb.search(tags=..., history=...)`。 */
  readonly args: readonly { readonly name: string; readonly value: Expr; readonly pos: Pos }[];
  /** 投影：`f(...).block` —— 只取某个输出键。 */
  readonly project?: string;
  /** 整个调用结果被赋给可用 `!`？ */
  readonly nonNull: boolean;
}

/** `prompt \`...\`` */
export interface TemplateExpr extends Node {
  readonly kind: "template";
  /** 模板正文（反引号内的原文，**未解析**）。 */
  readonly body: string;
  /** `.format(name = expr, ...)` 声明的局部别名。 */
  readonly format: readonly { readonly name: string; readonly value: Expr; readonly pos: Pos }[];
}

/* ══════════════ 条件 ══════════════ */

/**
 * 条件表达式 —— 与 `Expr` 分开，因为它只能由比较/逻辑构成。
 *
 * 关键：**比较的左右两侧都可以是字段引用或字面量**。
 * 这与引擎的 `Cond` 不同（后者右值只能是字面量或单个 otherField）——
 * lower 时把「字段 vs 字面量」映射成 `value`，把「字段 vs 字段」映射成
 * `otherField`。
 */
/**
 * `x elementOf container` —— x 是容器的一个元素。
 *
 * 表面语法是数学写法（元素在左）；lower 时把容器填进 Cond 的 field。
 * 右侧可以是字面量元组 `("a","b")`，也可以是容器字段。
 */
export interface ElementOfExpr extends Node {
  readonly kind: "elementOf";
  readonly left: CondOperand;
  readonly right: readonly Expr[] | FieldRef;
}

/**
 * `x subsetOf allowed` —— x 的每个元素都在 allowed 里。
 *
 * 只支持标量元素的数组（嵌套数组/对象之间不判相等）。
 */
export interface SubsetOfExpr extends Node {
  readonly kind: "subsetOf";
  readonly left: CondOperand;
  readonly right: readonly Expr[] | FieldRef;
}

export type CondExpr =
  | CompareExpr
  | ElementOfExpr
  | SubsetOfExpr
  | AndExpr
  | OrExpr
  | NotExpr
  | BoolLitExpr;

/** `a == b` / `a > b` / `a != null` */
export interface CompareExpr extends Node {
  readonly kind: "compare";
  readonly op: "eq" | "ne" | "gt" | "gte" | "lt" | "lte";
  readonly left: CondOperand;
  readonly right: CondOperand;
}

/** `x in ("a","b")` / `x in container` */
export interface InExpr extends Node {
  readonly kind: "in";
  readonly left: CondOperand;
  /** 字面量元组，或容器字段。 */
  readonly right: readonly Expr[] | FieldRef;
}

/**
 * `tags contains "a"`。
 *
 * 只有这一个集合算子 —— `containsAll/Any/None` 都能用 `&&` / `||` / `!`
 * 表达且编码等价，不单独提供。
 */
export interface ContainsExpr extends Node {
  readonly kind: "contains";
  readonly container: CondOperand;
  readonly item: Expr;
}

export interface AndExpr extends Node {
  readonly kind: "and";
  readonly items: readonly CondExpr[];
}

export interface OrExpr extends Node {
  readonly kind: "or";
  readonly items: readonly CondExpr[];
}

export interface NotExpr extends Node {
  readonly kind: "not";
  readonly inner: CondExpr;
}

/** 条件位置上的裸值是错误，但 `true` / `false` 字面量可以（常量分支）。 */
export interface BoolLitExpr extends Node {
  readonly kind: "bool";
  readonly value: boolean;
}

/**
 * 条件里的操作数：字面量或字段引用。
 *
 * `nonNull` 由 `!` 后缀置位（`a! > 0`）。
 */
/**
 * 条件里的操作数。
 *
 * 除了字面量与字段，还允许**函数/helper 调用**：
 *
 *     len(docs) > 0
 *     fmtDateTime(t) == "2026-01-01"
 *
 * 调用结果是值，参与比较的方式与字段相同。
 */
export type CondOperand =
  | { readonly kind: "literal"; readonly value: string | number | boolean | null; readonly pos: Pos }
  | { readonly kind: "field"; readonly path: string; readonly nonNull: boolean; readonly pos: Pos }
  | { readonly kind: "call"; readonly expr: Expr; readonly pos: Pos };

/* ══════════════ 语句 ══════════════ */

export type Stmt =
  | InputStmt
  | HelperStmt
  | AssignStmt
  | IfStmt
  | FailStmt;

/**
 * `helper planLine(plan) { ... }` —— **模板局部函数定义**。
 *
 * ## 为什么是顶层语句
 *
 * 模板里常有一段结构被复用多次：
 *
 *   ${for plan in g.plans}
 *    - 讲次名称:${plan.name}
 *    - 主讲老师:${plan.teacherName}
 *    - 讲次时间:${fmtDateTime(plan.startTime)} - ${fmtDateTime(plan.endTime)}
 *   ${endfor}
 *
 * 把它写成 `helper` 后，模板里只剩 `${planLine(plan)}`。
 *
 * ## 为什么不写在 prompt 正文里
 *
 * 定义是**代码**，不是要渲染的文本。混在正文里就得回答「定义本身占不占
 * 一行输出」这种问题（实测每个定义都会塞进一个空行）。作为顶层语句，
 * 它彻底不参与模板渲染 —— 与 prompt 的正文完全分离。
 *
 * ## 作用域
 *
 * 全局：同一 `.flow` 文件里所有 prompt 都能调用，与定义位置无关。
 */
export interface HelperStmt extends Node {
  readonly kind: "helper";
  readonly name: string;
  readonly params: readonly string[];
  /** 函数体（模板片段，可含 `${...}`）。 */
  readonly body: string;
}

/**
 * `input request.history = history;`
 *
 * 右侧省略表示同名。
 */
export interface InputStmt extends Node {
  readonly kind: "input";
  readonly field: string;
  /** 请求体路径；undefined 表示与 field 同名。 */
  readonly bodyPath?: string;
}

/**
 * 赋值语句 —— `.flow` 里几乎一切都是它。
 *
 *   文档 = kb.search(...)                → 函数调用
 *   result.x = abc                       → assign（或直接产出）
 *   prompt.x = prompt `...`              → prompt 节点
 *   result.reply = llm.text(...)         → llm 节点，直接写响应
 *   p, q = f(...)                        → 多输出解包
 *
 * 所以 AST 上统一是「左侧一组目标 + 右侧表达式」，具体是什么节点
 * 由 lowering 根据右侧形态决定。
 */
export interface AssignStmt extends Node {
  readonly kind: "assign";
  /** 左侧目标（多输出解包时多个）。 */
  readonly targets: readonly { readonly path: string; readonly pos: Pos }[];
  readonly value: Expr | CondExpr;
}

/**
 * `if cond { ... } else if cond { ... } else { ... }`
 */
export interface IfStmt extends Node {
  readonly kind: "if";
  readonly branches: readonly {
    /** `else` 分支为 undefined。 */
    readonly cond?: CondExpr;
    readonly body: readonly Stmt[];
    readonly pos: Pos;
  }[];
}

/**
 * `fail retryable "质检未通过：{qc.issues}";`
 *
 * `{field}` 是插值（对应 YAML 的 detailFrom）。
 */
export interface FailStmt extends Node {
  readonly kind: "fail";
  readonly mode: "critical" | "retryable";
  readonly message: string;
  /** 消息里引用的字段（从 `{...}` 解析出来）。 */
  readonly interpolates: readonly string[];
}

/* ══════════════ 文件 ══════════════ */

export interface FlowFile {
  readonly stmts: readonly Stmt[];
}
