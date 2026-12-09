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
  /**
   * 这个位置来自**哪个文件**（多文件包）。单文件编译 / 内联语句为 null。
   *
   * 由 `stampOrigins` 在装配后按 `origins` 回填 —— AST 里每个节点因此都
   * 知道自己来自原文件哪一行，而不是「内联拼接后的行号」。
   */
  readonly file?: string | null;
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
  | AttrExpr
  /* 布尔表达式（比较 / 逻辑 / 集合）—— 见下方 `CondExpr` 说明 */
  | CompareExpr
  | ElementOfExpr
  | IsEmptyExpr
  | AndExpr
  | OrExpr
  | NotExpr
  | ProjExpr;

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

/**
 * **元素相对投影**：`.<field>`（如 `sortBy(plans, .startTime)` 里的 `.startTime`）。
 *
 * 它只在**数组函数**（map / filter / sortBy / count / findFirst）的参数里出现，
 * 语义是「对当前元素取这个字段」。运行期 eval 会为每个元素绑一个局部作用域，
 * `ProjExpr` 从中取 `field`。
 *
 * 不引入完整的 lambda / 闭包 —— 只允许「取字段」这一种投影，够表达排序键、
 * 过滤条件（`filter(plans, .startTime > now())`）。这保持了强类型：字段名
 * 在编译期用元素的 object 类型校验。
 */
export interface ProjExpr extends Node {
  readonly kind: "proj";
  /** 相对当前元素的字段名。 */
  readonly field: string;
}

/** 函数 / helper 调用。`to` 是可选的目标（`f(...).k`）。 */
export interface CallExpr extends Node {
  readonly kind: "call";
  readonly fn: string;
  /** 关键字参数：`kb.search(tags=..., history=...)`。 */
  readonly args: readonly { readonly name: string; readonly value: Expr; readonly pos: Pos }[];
  /**
   * **`returns=` 的类型表达式**（`llm.object(returns={...})`）。
   *
   * 它**不放进 `args`** —— `args` 全是值表达式（`Expr`），而 `returns` 是
   * 类型（`TypeExpr` = `FieldType`）。早先把它硬塞进 `args` 里再用
   * `as Expr` 蒙混，导致「值」和「类型」在同一字段混住，读写两端都要 cast。
   *
   * 现在单列：`args` 纯值，`returns` 纯类型 + 它自己的 pos（报错要定位）。
   */
  readonly returns?: { readonly type: TypeExpr; readonly pos: Pos };
  /**
   * 取字段：`helper(x).field` —— **只适用于 helper，且只允许一层**。
   *
   * ## 为什么函数调用不许写投影
   *
   * `a = f(x).b` 让「一次调用产出一个值」这条约定出现例外：
   * 它把「调用」和「取字段」压进一条语句，读的人无法一眼看出
   * 这里其实有两次语义动作。多层投影（`f(x).a.b`）更糟 ——
   * 类型链、lower 的输出键映射、运行期求值三处都要跟着下钻。
   *
   * 统一形态是两步：
   *
   *     a = f(x);      # 一步：调用，产出一个值
   *     b = a.b;       # 一步：取字段
   *
   * ## 为什么 helper 还留着
   *
   * 模板 `${...}` 里没有赋值语句，`${profileBasic(p, n).hasCity}`
   * 是取 helper 返回对象的字段的**唯一**写法。它不是 flow 语句，
   * 不产生节点，也不参与「一条语句一个外部操作」。
   *
   * 函数调用上的投影由 checker 报错，这里保留字段只为让解析器
   * 能给出**语义错误**（带行号与提示），而不是笼统的语法错误。
   */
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

/* ══════════════ 条件（布尔表达式） ══════════════ */

/**
 * ## 为什么条件不再是独立的一棵树
 *
 * 早先 `CondExpr` 是一套**平行的 AST**，操作数是 `CondOperand`（字面量 /
 * 字段 / 调用），与 `Expr` 完全不共享。这带来两个问题：
 *
 *   ① 模板里的 `${if ...}` 被迫复用 flow 的条件语法 → 通用表达式用不了
 *      （`${if a + b > 5}` 解析失败）
 *   ② checker / lower 各有一份 `isCondExpr`，且都漏了 `isEmpty` →
 *      `ok = x isEmpty` 能过检查、却在 lower 崩
 *
 * 现在条件就是 `Expr` 的一部分：**比较和逻辑都是普通表达式节点**，
 * 操作数也是普通 `Expr`。这样：
 *
 *   - 模板条件天然是通用表达式（不需要第二套语法）
 *   - `output.ok = x isEmpty` 合法（它就是个布尔值）
 *   - 只有 `IfStmt.cond` 用 `CondExpr` 这个**受限别名**，语义是
 *     「必须是 bool 的表达式且能落进 `Cond`（存储形态）」
 *
 * ## `CondExpr` 是什么
 *
 * 它不是另一棵树，只是「`Expr` 里可以当条件的那些」。`lower` 负责把它
 * 翻译成 schema 的 `Cond`（存储形态）。**`Cond` 只存在于 lower 之后**。
 */
export type CondExpr =
  | CompareExpr
  | ElementOfExpr
  | IsEmptyExpr
  | AndExpr
  | OrExpr
  | NotExpr
  | BoolLit;

/** `a == b` / `a > b` / `a != null`。两侧都是普通表达式。 */
export interface CompareExpr extends Node {
  readonly kind: "compare";
  readonly op: "eq" | "ne" | "gt" | "gte" | "lt" | "lte";
  readonly left: Expr;
  readonly right: Expr;
}

/**
 * `x elementOf container` —— x 是容器的一个元素。
 *
 * 表面语法是数学写法（元素在左）；lower 时把容器填进 `Cond` 的 field。
 * 右侧可以是字面量元组 `("a","b")`，也可以是容器字段。
 */
export interface ElementOfExpr extends Node {
  readonly kind: "elementOf";
  readonly left: Expr;
  readonly right: readonly Expr[] | FieldRef;
}

/**
 * `x isEmpty` —— 容器为空（数组长度 0 / 字符串空串）。
 *
 * **一元算子**（`arity: "none"`）：没有右操作数。
 *
 * 它现在是普通布尔表达式：既能进 `if`，也能赋给字段
 * （`ok = x isEmpty`）—— 后者 lower 成 `assign` + `expr`。
 */
export interface IsEmptyExpr extends Node {
  readonly kind: "isEmpty";
  readonly left: Expr;
}

export interface AndExpr extends Node {
  readonly kind: "and";
  readonly items: readonly Expr[];
}

export interface OrExpr extends Node {
  readonly kind: "or";
  readonly items: readonly Expr[];
}

export interface NotExpr extends Node {
  readonly kind: "not";
  readonly inner: Expr;
}

/* ══════════════ 表达式判定工具 ══════════════ */

/**
 * 字面量表达式 —— `"x"` / `1` / `true` / `null`。
 *
 * ## 为什么需要这个类型
 *
 * 条件从「独立 AST（`CondOperand` 的 `literal` 形态）」改成「普通 `Expr`」
 * 之后，判断「这个操作数是不是字面量」不能再靠 `kind === "literal"`，
 * 而要认这四个节点。所有需要这个判定的地方（checker / eval / lower /
 * cond-encodable）都**必须**用这里的工具，否则四处各写一份，迟早不一致
 * —— 那正是这次重构要消灭的问题。
 */
export type LiteralExpr = StringLit | NumberLit | BoolLit | NullLit;

/** 是不是字面量表达式。 */
export function isLiteralExpr(e: Expr): e is LiteralExpr {
  return e.kind === "string" || e.kind === "number" || e.kind === "bool" || e.kind === "null";
}

/** 取字面量的值；不是字面量返回 `undefined`（注意 `null` 字面量返回 `null`）。 */
export function literalValueOf(e: Expr): string | number | boolean | null | undefined {
  if (e.kind === "string" || e.kind === "number" || e.kind === "bool") return e.value;
  if (e.kind === "null") return null;
  return undefined;
}

/** 是不是字段引用。 */
export function isFieldRef(e: Expr): e is FieldRef {
  return e.kind === "field";
}

/**
 * 是不是**布尔表达式**（能当条件用的那些）。
 *
 * 注意 `true` / `false` 字面量也算 —— 常量分支是合法的。
 */
export function isBoolExpr(e: Expr): e is CondExpr {
  return (
    e.kind === "compare" ||
    e.kind === "elementOf" ||
    e.kind === "isEmpty" ||
    e.kind === "and" ||
    e.kind === "or" ||
    e.kind === "not" ||
    e.kind === "bool"
  );
}

/** 变量的 `!` 后缀（非空断言）—— 只有字段引用有。 */
export function nonNullOf(e: Expr): boolean {
  return e.kind === "field" ? e.nonNull : false;
}

/* ══════════════ 语句 ══════════════ */

export type Stmt =
  | AssignStmt
  | IfStmt
  | FailStmt;

/**
 * `promptfn` —— prompt 语言定义的**可编译函数**（替代旧的 `.prompt-macros` 宏）。
 *
 * ## 与旧宏的区别
 *
 * 旧宏是纯文本替换、无类型、定义在单独 `.prompt-macros` 文件。promptfn：
 *
 *   - 定义在 `.flow` 里（每个 flow 自带，动态编译）
 *   - 参数**必带类型**，且类型只能绑定已有字段（`p: input.facts`）
 *   - 返回类型：不写 = `str`；写了也必须绑定字段（`-> input.facts`）
 *   - 模板体 → str；表达式体 → 由声明/推断决定
 *
 * ## 语法
 *
 * ```text
 * factLines(facts: input.facts):
 *   '''${for f in facts}- [${f.id}] ${f.title}: ${f.value}
 * ${endfor}'''
 *
 * first(facts: input.facts) -> input.facts[0]:
 *   facts[0]
 * ```
 */
export interface PromptFnStmt extends Node {
  readonly kind: "promptfn";
  readonly name: string;
  /** 参数：名字 + **绑定的数据源字段**（类型与之相同，如 `input.facts`）。 */
  readonly params: readonly PromptFnParam[];
  /**
   * 返回类型绑定。`null` = 默认 str（仅模板体合法）。
   * 非 null 时是一个字段路径（可带 `[0]` 取元素类型，如 `input.facts[0]`）。
   */
  readonly returnBind: string | null;
  /** 返回类型绑定所在的源码位置（报错用）。 */
  readonly returnPos: Pos | null;
  /** 函数体：模板体（`kind:"template"`）或表达式体（任意 Expr）。 */
  readonly body: PromptFnBody;
}

export interface PromptFnParam {
  readonly name: string;
  /** 绑定的数据源字段路径（可带 `[0]` 取元素类型）。 */
  readonly bind: string;
  readonly pos: Pos;
}

/** 函数体：模板体（渲染成 str）或表达式体（求值，类型随声明）。 */
export type PromptFnBody =
  | { readonly kind: "template"; readonly body: string; readonly pos: Pos }
  | { readonly kind: "expr"; readonly value: Expr; readonly pos: Pos };

/**
 * `prompt_macro planLine(plan) { ... }` —— **模板局部函数定义**。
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
 * `if cond: stmt` —— **单语句、无 else**。
 *
 * ## 为什么砍掉 else / else if / 块体
 *
 * 早先是 `if c { a; b; } else if c2 { ... } else { ... }`，一个 `if`
 * 挂一棵多分支树。那让 AST、图、编辑器都必须处理「N 个分支 × M 条语句」
 * 的二维结构 —— 语句路径要写成 `"5.1.0"`，图上要画分支分组框。
 *
 * 现在：**一个 `if` 只管一条语句，不关心别人**。等价写法是再写一条
 * 独立 `if`，条件里自己取反：
 *
 * ```text
 * if input.kind == "a": output.text = prompt `A`;
 * if !(input.kind == "a"): output.text = prompt `B`;
 * ```
 *
 * 这样 AST 是平的，图是链式的，编辑器点一个 if 就编辑那一条。
 *
 * ## 语义没有被削弱
 *
 * `else` 的本质是「前面所有条件都不成立」，那本来就是**可以用条件表达
 * 的**（`!c1 && !c2`）。lower 之后每个分支都变成带 `when` 的节点，
 * `else` 只是 `when: not(any(...))` 的语法糖 —— 去掉它不损失任何表达
 * 能力，只是把糖去掉了。
 *
 * 发布期的 z3 穷尽性证明**照旧成立**：它看的是 `when` 的语义，
 * 不关心语法里有没有 `else`。
 *
 * ## 为什么 `body` 是单条语句而不是数组
 *
 * 多语句块意味着「if 是容器」。但每个节点本来就是独立执行的，
 * 块只是书写上的分组。要表达「a 和 b 都受同一个条件控制」，
 * 写两条 if 即可（条件重复一次），换来 AST / 图 / 编辑器的全面简化。
 */
export interface IfStmt extends Node {
  readonly kind: "if";
  readonly cond: CondExpr;
  /** 受这个条件控制的那**一条**语句。 */
  readonly body: Stmt;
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
