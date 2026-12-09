/**
 * `.flow` → `StoredFlow` 的 lowering。
 *
 * ## 职责
 *
 * 把「语句 + 条件」翻译成「节点 + when」。转换后与 YAML 版本**完全同构** ——
 * 引擎、编辑器、trace、看板都不需要知道定义原本是什么语法。
 *
 * ## 三条映射规则
 *
 * 1. **赋值左侧 → 节点的目标字段**
 *
 *        docs = kb.search(...)            → function + to:{docs:docs}
 *        result.reply = llm.text(...)     → llm + to:{text:result.reply}
 *        a = b                            → assign + assign:{a:b}
 *
 * 2. **`if` 块 → 块内每个节点带 when**
 *
 *        if x == "a" { p = 1; q = 2; }    → p、q 两个节点都带 `when: eq(x,"a")`
 *
 *    嵌套 if 合并成 `all(c1, c2)`。
 *
 * 3. **节点 id 在内部派生**
 *
 *    `.flow` 里没有节点名。id 只用于 trace 分组与数据库主键，规则是
 *    `<种类>@<目标字段>`，冲突时加序号。**用户看不到也不需要知道**。
 */

import type { FieldType } from "@silvermelon233/cflows-schema";
import type { PromptFnStmt } from "./ast.js";
import type { StoredFlow, StoredNode } from "@silvermelon233/cflows-schema";
import { getBuiltinFn, resolveInTable, type Cond } from "@silvermelon233/cflows-schema";
import { getFunction } from "@silvermelon233/cflows-engine";
import { unencodableIn } from "./cond-encodable.js";
import { exprToSource } from "./emit.js";
import { isBoolExpr, isFieldRef, isLiteralExpr, literalValueOf as literalValOf } from "./ast.js";

import type {
  AssignStmt,
  CondExpr,
  Expr,
  FailStmt,
  FlowFile,
  IfStmt,
  Stmt,
  TypeExpr,
} from "./ast.js";
import type { CheckResult } from "./checker.js";

export interface LowerError {
  readonly line: number;
  readonly column: number;
  readonly message: string;
}

export interface LowerOptions {
  /** flow 名（入库主键，必须是小写+下划线）。 */
  readonly name: string;
  readonly description?: string;
  /** 检查器的产出（类型表 + 各字段的产出位置）。 */
  readonly checked: CheckResult;
  /**
   * promptfn 表（运行时称「宏表」，沿用 `StoredFlow.macros` 字段名）——
   * 来自 `.promptfn` 文件里的 `promptfn` 定义。
   *
   * promptfn 是带类型的模板函数：不产生节点，只随 StoredFlow 一起存下来
   * 供渲染期查表。定义在 dsl 的 `parser.ts` / `checker.ts`（`PromptFnStmt`）。
   */
  readonly macros?: readonly {
    readonly name: string;
    readonly params: readonly string[];
    readonly body: string;
    readonly exprBody?: string;
  }[];
  /** prompt 函数定义（来自 `<flow名>.promptfn` 独立文件，顺序无关）。 */
  readonly promptFns?: readonly PromptFnStmt[];
}

export interface LowerResult {
  readonly flow: StoredFlow | null;
  /**
   * 宏表：`helper name(params) ...` 的定义。
   *
   * 宏不产生节点（纯文本替换），所以单独返回，由调用方交给模板渲染器。
   */
  readonly macros: ReadonlyMap<
    string,
    { readonly name: string; readonly params: readonly string[]; readonly body: string; readonly exprBody?: string }
  >;
  readonly errors: readonly LowerError[];
}

/* ══════════════ 节点 id 派生 ══════════════ */

/**
 * 从「种类 + 目标字段」派生内部 id。
 *
 * 规则：
 *   - 去掉点，转 camelCase：`output.reply` → `resultReply`
 *   - 加种类前缀避免不同 kind 撞车：`function@docs` → `fnDocs`
 *   - 冲突时加 `_2` / `_3`
 *
 * 这个 id **不出现在 .flow 源码里**，只用于 trace / 报错 / 数据库。
 */
class IdAllocator {
  private readonly used = new Set<string>();

  alloc(kind: string, target: string): string {
    const base = `${prefixOf(kind)}${camelOf(target)}`;
    /*
     * 冲突时加数字后缀。
     *
     * **不能用下划线** —— StoredFlowSchema 要求节点 id 是
     * `/^[a-z][A-Za-z0-9]*$/`（不含下划线）。那是历史约定：id 会作为
     * 默认输出前缀（`<id>.text`），下划线在路径里不好看也容易与字段名混。
     */
    let id = base;
    let n = 2;
    while (this.used.has(id)) {
      id = `${base}${n}`;
      n++;
    }
    this.used.add(id);
    return id;
  }
}

function prefixOf(kind: string): string {
  switch (kind) {
    case "request": return "req";
    case "function": return "fn";
    case "prompt": return "prompt";
    case "llm": return "llm";
    case "assign": return "set";
    case "fail": return "fail";
    default: return kind;
  }
}

/** `output.reply` → `ResultReply`；`docs` → `Docs`。 */
function camelOf(field: string): string {
  return field
    .split(".")
    .map((s) => s.charAt(0).toUpperCase() + s.slice(1))
    .join("")
    .replace(/[^A-Za-z0-9]/g, "");
}

/* ══════════════ lowering ══════════════ */

class Lowerer {
  /** 宏表：`helper name(params) ...` 定义，交给运行期查表。 */
  /** 宏表（由 `.prompt-macros` 文件注入，不是从 `.flow` 语句收集的）。 */
  private readonly macros: Map<string, { name: string; params: readonly string[]; body: string; exprBody?: string }>;
  /**
   * 响应字段：`output.x` → 真实产出它的内部字段。
   *
   * `.flow` 允许直接写 `output.text = ...`，但引擎要求 `output.*` **只能**
   * 由 output 节点产出（它是「world 字段 → 响应键」的唯一映射点，也是
   * 覆盖证明的对象）。所以 lower 做一次重定向：
   *
   *     result.text = f(...)      →  节点写 `out.text`，最后补一个
   *                                   output 节点 `from: {result.text: out.text}`
   *
   * 这样作者不必手写 output 节点，而引擎侧的结构完全合规。
   */
  private readonly ids = new IdAllocator();
  private readonly nodes: StoredNode[] = [];
  private readonly errors: LowerError[] = [];

  constructor(
    private readonly opts: LowerOptions,
    private readonly types: ReadonlyMap<string, FieldType>,
  ) {
    /* 宏由 `<flow名>.prompt-macros` 注入 —— `.flow` 里不再有宏定义语句 */
    this.macros = new Map(
      (opts.macros ?? []).map((m) => [
        m.name,
        { name: m.name, params: [...m.params], body: m.body, ...(m.exprBody !== undefined ? { exprBody: m.exprBody } : {}) },
      ]),
    );
  }

  private err(at: { line: number; column: number }, message: string, hint?: string): void {
    this.errors.push({
      line: at.line,
      column: at.column,
      message: hint ? `${message}\n    → ${hint}` : message,
    });
  }

  /**
   * 赋值目标原样返回。
   *
   * ## 为什么不再重定向
   *
   * 早先这里把 `output.text` 改成 `__out.text`，再补一个 output 节点
   * 映射回去 —— 因为那时的引擎要求「响应字段必须由 output 节点产出」。
   * 这条约束已经去掉：`output` 只是**画图时聚合出来的虚拟端点**，
   * 写 `output.text` 和写普通变量是同一件事。
   *
   * 留着这层搬运只会带来麻烦：
   *
   *   · 类型表里多出 `__out.*` 一串别名，和 `output` 树并存
   *   · 整块赋值（`output = {...}`）与逐字段赋值（`output.x = ...`）
   *     产出形状不同（一个 1 节点、一个 2 节点）
   *   · 排查时看到 `__out` 一头雾水 —— 源码里根本没有这个名字
   */
  private redirectResponseTarget(path: string): string {
    return path;
  }

  /** 把一个语句（在条件 cond 下）展开成节点。 */
  private lowerStmt(s: Stmt, when: Cond | undefined): void {
    switch (s.kind) {
      case "assign":
        this.lowerAssign(s, when);
        return;
      case "if":
        this.lowerIf(s, when);
        return;
      case "fail":
        this.lowerFail(s, when);
        return;
    }
  }

  /**
   * `if cond: stmt` —— 把条件并进这一条语句的 when。
   *
   * ## 为什么不再有「else 的条件取反」
   *
   * 早先是 `if c1 {} else if c2 {} else {}`，lower 需要累积前面所有
   * 分支条件、给 `else` 合出 `not(c1 or c2)`。
   *
   * 现在每个 `if` 都**独立**，不关心别的 `if` 写了什么 —— 想表达
   * 「否则」就在条件里自己否定：
   *
   * ```text
   * if input.kind == "a": ...
   * if !(input.kind elementOf ("a")): ...
   * ```
   *
   * 这样 lower 不需要跨分支状态，「一个 if → 一个 when」是纯局部的。
   *
   * ## 嵌套 if
   *
   * 语法上禁止（parser 报错），但 lower 仍然合并外层条件 —— 万一
   * 构造出嵌套 AST（测试、程序化生成），语义仍是 `all(outer, inner)`。
   */
  private lowerIf(s: IfStmt, outer: Cond | undefined): void {
    const own = this.toCond(s.cond);
    this.lowerStmt(s.body, combine(outer, own));
  }

  private lowerFail(s: FailStmt, when: Cond | undefined): void {
    this.nodes.push({
      kind: "fail",
      id: this.ids.alloc("fail", s.message.slice(0, 12) || "x"),
      failure: s.mode,
      message: s.message,
      ...(s.interpolates[0] ? { detailFrom: s.interpolates[0] } : {}),
      ...(when ? { when } : {}),
    });
  }

  /**
   * 赋值语句 —— 按右侧形态决定节点种类。
   */
  private lowerAssign(s: AssignStmt, when: Cond | undefined): void {
    const v = s.value;

    /* 目标路径（第一个；多输出的情况由对应分支处理） */
    const target = this.redirectResponseTarget(s.targets[0]!.path);

    /* 模板 → prompt 节点 */
    if (v.kind === "template") {
      /*
       * 模板**原样入库**，运行期直接按 `${...}` 语法渲染。
       *
       * 之前这里会「降级成 Handlebars」再存 —— 那让同一段语义要在两种
       * 语法里各实现一遍，而且两套语义并不一致（`ne` 在 null 上恒 false、
       * `not` helper 根本不存在、`or` 返回字符串）。所以降级层已删除，
       * 存的就是作者写的原文，与 `.flow` 源文件一字不差。
       */
      this.nodes.push({
        kind: "prompt",
        id: this.ids.alloc("prompt", target),
        template: v.body,
        ...(target ? { to: { text: target } } : {}),
        ...(when ? { when } : {}),
      });
      return;
    }

    /*
     * 条件表达式赋值（`ok = a > 0`）→ **表达式赋值**。
     *
     * `evalValue` 本来就能求值条件 AST（`isCondAst` → `evalCondAst`），
     * 所以把布尔结果写进字段是纯求值，不需要 function 节点。
     * 这样 `ok = xs subsetOf (...)` / `ok = n > 0` 走同一条路。
     */
    if (isBoolExpr(v)) {
      this.lowerExprAssign(s, when);
      return;
    }

    /* 函数 / llm 调用 */
    if (v.kind === "call") {
      this.lowerCall(s, v, when);
      return;
    }

    /*
     * 算术 / 拼接 / 索引 / 切片 / attr / 内建函数调用 → **表达式赋值**。
     *
     * 这些都是「值位置的计算」，运行期一次求值即可，不该变成 DAG 节点。
     */
    if (
      v.kind === "arith" || v.kind === "concat" || v.kind === "index" ||
      v.kind === "slice" || v.kind === "attr"
    ) {
      this.lowerExprAssign(s, when);
      return;
    }

    /* 其余（字面量、字段引用、数组、对象）→ assign 节点 */
    this.lowerAssignNode(s, when);
  }

  private lowerCall(
    s: AssignStmt,
    v: Extract<Expr, { kind: "call" }>,
    when: Cond | undefined,
  ): void {
    /*
     * **内建函数**（`len` / `subsetOf`）在 lower 阶段走「表达式赋值」，
     * 与算术/拼接同一条路 —— 不产生 function 节点。
     */
    if (getBuiltinFn(v.fn)) {
      this.lowerExprAssign(s, when);
      return;
    }

    const first = this.redirectResponseTarget(s.targets[0]!.path);

    /* llm.text */
    if (v.fn === "llm.text") {
      this.nodes.push({
        kind: "llm",
        id: this.ids.alloc("llm", first),
        mode: "text",
        from: {
          user_prompt: argField(v, "user"),
          ...(argField(v, "system") ? { system_prompt: argField(v, "system") } : {}),
        },
        to: { text: first },
        slots: llmSlots(v, "main"),
        ...(when ? { when } : {}),
      });
      return;
    }

    /* llm.object */
    if (v.fn === "llm.object") {
      const ret = v.args.find((a) => a.name === "returns");
      const t = ret?.value as unknown as TypeExpr | undefined;
      this.nodes.push({
        kind: "llm",
        id: this.ids.alloc("llm", first),
        mode: "object",
        from: {
          user_prompt: argField(v, "user"),
          ...(argField(v, "system") ? { system_prompt: argField(v, "system") } : {}),
        },
        ...(t ? { outputSchema: typeExprToRecord(t) } : {}),
        /*
         * 对象模式**必须**用 `to` 指定命名空间。
         *
         * `to` 在 llm 节点的语义是「输出前缀」（`to:{ns:X}` 让字段落在
         * `X.*`），不是「改写到别的字段」。不写的话前缀默认是节点 id，
         * 于是产出 `llmPlanning.tags` 而不是 `planning.tags` ——
         * 下游引用 `planning.tags` 就找不到生产者。
         */
        to: { ns: first },
        slots: llmSlots(v, "planner"),
        ...(when ? { when } : {}),
      });
      return;
    }

    /*
     * 普通函数：输出键 → 写入字段。
     *
     * 左侧永远是**单个目标**（解析器保证）：
     *
     *   单输出：`a = f(x)`      → 输出键是那个唯一的键，写到 a
     *   多输出：`r = f(x)`      → **接住整个对象**，`r` 是 `{ k1, k2, … }`
     *
     * 多输出用单个变量接时，`to` 里每个输出键都映射到同一个目标 ——
     * 运行期 `runFunction` 按输出键逐个取 `r.value[key]`，再把整个对象
     * 写到 `r`。这样 `r.course` / `r.courses` 都能取到。
     *
     * 单输出不能按左侧名字取键 —— 运行期按输出键去 `r.value[key]` 取，
     * `output.text = text.splitMessages(...)` 的输出键是 `messages`，
     * 按左侧 `text` 取会拼出 `r.value.text`（undefined）。
     */
    const spec = getFunction(v.fn).unwrapOr(null);
    const outKeys = spec ? Object.keys(spec.outputs) : [];
    const singleKey = outKeys.length === 1 ? outKeys[0]! : null;
    const only = s.targets[0]!.path;

    const to: Record<string, string> = {};
    if (singleKey) {
      to[singleKey] = this.redirectResponseTarget(only);
    } else {
      /*
       * 多输出：每个输出键写到 `<目标>.<输出键>`。
       *
       *   r = course.bundle(...)   →   to: { course: "r.course",
       *                                       courses: "r.courses" }
       *
       * **不能全写同一个目标** —— materialize 里是
       * `mapped[to[key]] = r.value[key]`，多个键指向同一个字段会互相
       * 覆盖，最后只剩一个（实测：`courseBundleResult.courses` 找不到
       * 生产者，dispatch 报 missing-input）。
       *
       * 写成子路径后，`r.course` / `r.courses` 各自是独立字段，
       * 下游 `course = r.course` 能正常取到。
       */
      const base = this.redirectResponseTarget(only);
      for (const key of outKeys) to[key] = `${base}.${key}`;
      if (outKeys.length === 0) to[lastSeg(only)] = base;
    }

    const from: Record<string, string> = {};
    for (const a of v.args) {
      const src = fieldOfExpr(a.value);
      if (src) from[a.name] = src;
      else this.err(a.pos, `${v.fn} 的参数 ${a.name} 必须是字段引用`);
    }

    this.nodes.push({
      kind: "function",
      id: this.ids.alloc("function", first),
      fn: v.fn,
      from,
      ...(Object.keys(to).length > 0 ? { to } : {}),
      ...(when ? { when } : {}),
    });
  }

  /**
   * **表达式赋值**：`n = len(docs)` / `tasks = a ++ b`。
   *
   * 产出一个 `assign` 节点，值放在 `expr` 里（AST 原样序列化）。
   * 运行期由 `nodes.ts` 的 `runAssign` 用 `evalValue` 求值。
   *
   * ## 为什么需要它
   *
   * 内建函数（`len` / `subsetOf`）和算术/拼接都是**值位置**的计算，
   * 不产生 function 节点（那是一次 DAG 调度 + 可能的外部调用）。
   * 它们应该是一次纯求值 —— 所以走 assign + expr。
   */
  private lowerExprAssign(s: AssignStmt, when: Cond | undefined): void {
    const expr: Record<string, unknown> = {};
    for (const tgt of s.targets) {
      expr[this.redirectResponseTarget(tgt.path)] = s.value;
    }
    this.nodes.push({
      kind: "assign",
      id: this.ids.alloc("assign", s.targets[0]!.path),
      /* `assign` 必填（schema 要求），表达式赋值时给空对象 */
      assign: {},
      expr: expr as never,
      ...(when ? { when } : {}),
    });
  }

  /** 字面量 / 字段引用赋值 → assign 节点。 */
  private lowerAssignNode(s: AssignStmt, when: Cond | undefined): void {
    const assign: Record<string, unknown> = {};
    const from: Record<string, string> = {};
    const literal: Record<string, unknown> = {};

    for (const tgt of s.targets) {
      const v = s.value;
      const dst = this.redirectResponseTarget(tgt.path);

      /* 字段引用 */
      if (v.kind === "field") {
        assign[dst] = v.path;
        from[dst] = v.path;
        continue;
      }

      /* 字面量：字符串包成 {literal}（否则会被当成字段名） */
      const lit = literalOf(v);
      if (lit === UNSUPPORTED) {
        this.err(tgt.pos, `不支持的赋值形态：${(v as { kind: string }).kind}`);
        continue;
      }
      if (typeof lit === "string") {
        assign[dst] = { literal: lit };
        literal[dst] = lit;
      } else {
        assign[dst] = lit;
        literal[dst] = lit;
      }
    }

    if (Object.keys(assign).length === 0) return;

    this.nodes.push({
      kind: "assign",
      id: this.ids.alloc("assign", s.targets[0]!.path),
      assign: assign as never,
      ...(when ? { when } : {}),
    });
  }

  /* ── 条件 lowering ── */

  /**
   * `CondExpr`（AST）→ `Cond`（引擎）。
   *
   * 关键转换：
   *
   *   `x elementOf container`   →  {field: <容器>, op:"elementOf", ...}
   *
   * 也就是「表面语法是元素在左，存储层是容器在 field」—— 因为 Cond 的
   * field 只能是字段名，而容器通常是字段。
   */
  private toCond(c: Expr): Cond {
    switch (c.kind) {
      case "bool":
        /* 常量条件：用 `true == true` 表达（引擎没有 bool 字面量条件） */
        return c.value
          ? { field: "__alwaysTrue", op: "eq", value: true }
          : { field: "__alwaysTrue", op: "eq", value: false };
      case "and":
        return { all: c.items.map((x) => this.toCond(x)) };
      case "or":
        return { any: c.items.map((x) => this.toCond(x)) };
      case "not":
        return { not: this.toCond(c.inner) };
      case "compare":
        return this.compareCond(c);
      case "elementOf":
        return this.elementOfCond(c);
      case "isEmpty":
        return this.isEmptyCond(c);

      default:
        /*
         * 裸字段当条件：`if planning.blocked { ... }`。
         *
         * 这是**合法且常用**的写法（字段本身是 bool）。`Cond` 没有
         * 「裸字段」形态，所以降级成 `field == true`，语义完全相同。
         *
         * 其余非 bool 的值表达式（`if a + b`）checker 已拒，这里兜底。
         */
        if (c.kind === "field") {
          return {
            field: c.path,
            op: "eq",
            value: true,
            ...(c.nonNull ? { nonNull: true } : {}),
          } as Cond;
        }
        this.err(
          c.pos,
          `if 的条件必须是 bool，实际是 ${c.kind}`,
          "判空写 `x isEmpty` 或 `len(xs) > 0`。",
        );
        return { field: "__alwaysTrue", op: "eq", value: true };
    }
  }

  /**
   * `x isEmpty` → `{field: <x>, op:"isEmpty"}`。
   *
   * **一元算子**：没有右操作数，所以不需要任何组合处理。
   */
  private isEmptyCond(c: Extract<CondExpr, { kind: "isEmpty" }>): Cond {
    if (isFieldRef(c.left)) {
      return {
        field: c.left.path,
        op: "isEmpty",
        ...(c.left.nonNull ? { nonNull: true } : {}),
      } as Cond;
    }
    /*
     * 字面量 / 函数调用判空：Cond 只能装字段名，装不下。
     * `n = len(xs); if n == 0` 是等价写法。
     */
    this.err(
      c.pos,
      "isEmpty 的左侧必须是字段",
      c.left.kind === "call"
        ? "条件里不能直接调用函数。用 `n = len(x); if n == 0`。"
        : "字面量没有「空」的概念。",
    );
    return { field: "__alwaysTrue", op: "eq", value: true };
  }

  private compareCond(c: Extract<CondExpr, { kind: "compare" }>): Cond {
    const op = c.op;

    /* 字段 vs 字面量（含 null） */
    if (isFieldRef(c.left) && isLiteralExpr(c.right)) {
      return {
        field: c.left.path,
        op,
        value: literalValOf(c.right) as never,
        ...(c.left.nonNull ? { nonNull: true } : {}),
      } as Cond;
    }
    /* 字面量 vs 字段 —— 反转比较方向 */
    if (isLiteralExpr(c.left) && isFieldRef(c.right)) {
      const flipped = flipOp(op);
      return {
        field: c.right.path,
        op: flipped,
        value: literalValOf(c.left) as never,
        ...(c.right.nonNull ? { nonNull: true } : {}),
      } as Cond;
    }
    /*
     * 含函数调用 —— **防御性兜底**。
     *
     * 正常路径上 `unencodableIn` 已在 checker 阶段报过，lower 不会被调用
     * （`lowerFlow` 只接受通过检查的文件）。这里留着是因为 `lowerFlow`
     * 也可能被直接调用（脚本、测试），不能让静默错误溜进 `Cond`。
     */
    if (c.left.kind === "call" || c.right.kind === "call") {
      this.err(
        c.pos,
        "条件里不能直接调用函数",
        "先把结果赋给一个字段，再用字段比较。",
      );
      return { field: "__alwaysTrue", op: "eq", value: true };
    }

    /* 字段 vs 字段 */
    if (c.left.kind === "field" && c.right.kind === "field") {
      return {
        field: c.left.path,
        op,
        otherField: c.right.path,
        ...(c.left.nonNull ? { nonNull: true } : {}),
        ...(c.right.nonNull ? { otherNonNull: true } : {}),
      } as Cond;
    }

    /* 字面量 vs 字面量：常量比较，编译期可判 —— 这里退化成恒真/恒假 */
    this.err(c.pos, "两侧都是字面量的比较没有运行期意义");
    return { field: "__alwaysTrue", op: "eq", value: true };
  }

  private elementOfCond(c: Extract<CondExpr, { kind: "elementOf" }>): Cond {
    /*
     * 表面：`x elementOf container`
     *
     * 存储层 field 是**容器**（Cond 的 field 只能是字段名）：
     *
     *   x 是字面量 → {field:容器, op:"elementOf", values:[x]}
     *   x 是字段   → {field:容器, op:"elementOf", otherField:x}
     *   右侧是元组 → 无法用 field 表达容器（元组不是字段）→ 报错
     */
    if (isTuple(c.right)) {
      /*
       * `x elementOf ("a","b")`：容器是字面量元组。
       *
       * Cond 的 field 必须是字段名，所以只能把**左侧**当 field：
       *   {field:x, op:"elementOf", values:["a","b"]}
       * 这正好是「x 的取值 ∈ 集合」的语义，与 elementOf 的双向性一致。
       */
      if (!isFieldRef(c.left)) {
        this.err(c.pos, "elementOf 的左侧必须是字段（右侧是字面量元组时）");
        return { field: "__alwaysTrue", op: "eq", value: true };
      }

      /*
       * 元组元素必须**真的是常量**。
       *
       * 早先这里直接 `map(literalValueOf)`，而 `literalValueOf` 对不支持的
       * 表达式返回 `null` —— 于是 `("a", len(x))` 会静默变成 `["a", null]`，
       * 产出一个语义错误但能通过 z3 的条件。这里改成显式拒绝。
       */
      const values: (string | number | boolean | null)[] = [];
      for (const item of c.right) {
        if (!isLiteralExpr(item)) {
          this.err(
            item.pos,
            "elementOf 的字面量元组里只能是字面量",
            "函数调用/字段引用请写成 `x elementOf allowed` 的形式。",
          );
          continue;
        }
        values.push(literalValOf(item) as string | number | boolean | null);
      }
      if (values.length !== c.right.length) {
        return { field: "__alwaysTrue", op: "eq", value: true };
      }

      return {
        field: c.left.path,
        op: "elementOf",
        values,
        ...(c.left.nonNull ? { nonNull: true } : {}),
      } as Cond;
    }

    /*
     * 容器是字段 —— 优先用 `field=容器`（这是 elementOf 的自然形态：
     * 容器有 codec，元素可以是字面量或另一个字段）。
     *
     * 只有容器本身是字面量时才需要 `literal` 左操作数形态。
     */
    /*
     * 走到这里 c.right 一定不是元组（上面 return 了）—— 是字段引用。
     */
    if (isTuple(c.right)) {
      this.err(c.pos, "elementOf 的右侧必须是字段或字面量元组");
      return { field: "__alwaysTrue", op: "eq", value: true };
    }
    const container = (c.right as { readonly path: string }).path;

    /* 元素是字面量：{field:容器, op:elementOf, values:[元素]} */
    if (isLiteralExpr(c.left)) {
      return {
        field: container,
        op: "elementOf",
        values: [literalValOf(c.left) as never],
      } as unknown as Cond;
    }

    /* 元素是字段：{field:容器, op:elementOf, otherField:元素} */
    if (!isFieldRef(c.left)) {
      this.err(c.pos, "elementOf 的左侧必须是字段或字面量");
      return { field: container, op: "elementOf", values: [] } as unknown as Cond;
    }
    return {
      field: container,
      op: "elementOf",
      otherField: c.left.path,
      ...(c.left.nonNull ? { otherNonNull: true } : {}),
    } as unknown as Cond;
  }

  /* ── 入口 ── */

  run(file: FlowFile): LowerResult {
    /* prompt 函数 → 并入 macros 表（运行期渲染/求值查表）；不产生节点 */
    for (const s of this.opts.promptFns ?? []) {
      if (this.macros.has(s.name)) {
        this.err(s.pos, `promptfn ${s.name} 与已有宏/函数重名`);
        continue;
      }
      const params = s.params.map((p) => p.name);
      if (s.body.kind === "template") {
        this.macros.set(s.name, { name: s.name, params, body: s.body.body });
      } else {
        const srcR = exprToSource(s.body.value);
        if (srcR.isErr()) {
          this.err(s.body.pos, `promptfn ${s.name} 的表达式体无法转成源码：${srcR.error}`);
          continue;
        }
        this.macros.set(s.name, { name: s.name, params, body: "", exprBody: srcR.value });
      }
    }
    for (const s of file.stmts) this.lowerStmt(s, undefined);

    if (this.errors.length > 0) return { flow: null, macros: this.macros, errors: this.errors };

    /*
     * **不再生成 output 节点。**
     *
     * `output` 是**虚拟端点**：`output.text = ...` 就是一条普通 assign，
     * 直接写 `output.text` 这个字段，和写 `x` 没有任何区别。
     *
     * 早先这里会做两步搬运：
     *
     *     output.text = ...   →  节点写 __out.text
     *                         →  再补一个 output 节点把 __out.text 映射回去
     *
     * 那套设计的出发点是「引擎要求响应字段由专门的节点产出」。现在这条
     * 约束已经去掉了（output 只是画图时聚合出来的只读节点），所以：
     *
     *   · 不再有 `__out.*` 这种内部别名
     *   · 类型表里 `output` 保持一棵完整的树，不会被别名污染
     *   · `requiredOutputs` 直接由产物推导（见下方），不再靠 output 节点
     */

    /*
     * 响应字段：契约里声明的那些。
     *
     * 类型表里 `output` 是**一整棵树**（契约 seed 的结果），不是散键，
     * 所以要展开成 `output.<key>` → 类型。
     */
    const outputs: Record<string, FieldType> = {};
    const outputTree = this.types.get("output");
    if (outputTree?.kind === "object") {
      for (const [k, t] of Object.entries(outputTree.fields)) outputs[`output.${k}`] = t;
    }

    /*
     * **类型表原样冻结**（checker 不动点推导的收敛结果）。
     *
     * 不再需要补 `__out.*` 别名 —— 赋值目标不再重定向，类型表里
     * `output` 就是一整棵树，与契约完全一致。
     */
    const fieldTypes: Record<string, FieldType> = Object.fromEntries(this.types);

    return {
      flow: {
        name: this.opts.name,
        description: this.opts.description ?? "",
        inputs: null,
        outputs,
        requiredOutputs: Object.keys(outputs),
        nodes: this.nodes,
        fieldTypes,
        ...(this.macros.size > 0
          ? {
              macros: Object.fromEntries(
                [...this.macros].map(([k, v]) => [k, { ...v, params: [...v.params] }]),
              ),
            }
          : {}),
        updatedAt: 0,
      },
      macros: this.macros,
      errors: [],
    };
  }
}

/* ══════════════ 辅助 ══════════════ */

const UNSUPPORTED = Symbol("unsupported");

/** 比较符左右对调时算子要反转。 */
function flipOp(op: "eq" | "ne" | "gt" | "gte" | "lt" | "lte"): "eq" | "ne" | "gt" | "gte" | "lt" | "lte" {
  switch (op) {
    case "gt": return "lt";
    case "gte": return "lte";
    case "lt": return "gt";
    case "lte": return "gte";
    default: return op;
  }
}

/** 合并外层条件与本层条件。 */
function combine(outer: Cond | undefined, inner: Cond): Cond {
  if (!outer) return inner;
  return { all: [outer, inner] };
}

/** 调用的某个参数取字段引用。 */
function argField(v: Extract<Expr, { kind: "call" }>, name: string): string {
  const a = v.args.find((x) => x.name === name);
  return a ? fieldOfExpr(a.value) ?? "" : "";
}

/** 调用的某个参数取字符串字面量。 */
function argString(v: Extract<Expr, { kind: "call" }>, name: string): string | undefined {
  const a = v.args.find((x) => x.name === name);
  return a && a.value.kind === "string" ? a.value.value : undefined;
}

/** 调用的某个参数取数字字面量。 */
function argNumber(v: Extract<Expr, { kind: "call" }>, name: string): number | undefined {
  const a = v.args.find((x) => x.name === name);
  return a && a.value.kind === "number" ? a.value.value : undefined;
}

/** 调用的某个参数取数字数组字面量（`backoffMs=[1000, 2000]`）。 */
function argNumberArray(
  v: Extract<Expr, { kind: "call" }>,
  name: string,
): number[] | undefined {
  const a = v.args.find((x) => x.name === name);
  if (!a || a.value.kind !== "array") return undefined;
  const out: number[] = [];
  for (const it of a.value.items) {
    if (it.kind !== "number") return undefined;
    out.push(it.value);
  }
  return out;
}

/**
 * 从 `llm.*(...)` 的实参里取出**模型/重试槽位**。
 *
 * ## 为什么单独一个函数
 *
 * `llm.text` 与 `llm.object` 都要这套参数（`model` / `fallbackModel` /
 * `maxAttempts` / `backoffMs`），抽出来避免两处各写一遍、日后只改一处。
 *
 * 全部可选：不填时引擎用 profile 的默认值（见 `LlmSlotsSchema` 的文档表）。
 */
function llmSlots(
  v: Extract<Expr, { kind: "call" }>,
  defaultProfile: string,
): {
  profile: string;
  model?: string;
  fallbackModel?: string;
  maxAttempts?: number;
  backoffMs?: number[];
} {
  const model = argString(v, "model");
  const fallbackModel = argString(v, "fallbackModel");
  const maxAttempts = argNumber(v, "maxAttempts");
  const backoffMs = argNumberArray(v, "backoffMs");

  return {
    profile: argString(v, "profile") ?? defaultProfile,
    ...(model !== undefined ? { model } : {}),
    ...(fallbackModel !== undefined ? { fallbackModel } : {}),
    ...(maxAttempts !== undefined ? { maxAttempts } : {}),
    ...(backoffMs !== undefined ? { backoffMs } : {}),
  };
}

function fieldOfExpr(e: Expr): string | null {
  return e.kind === "field" ? e.path : null;
}

/** 字面量表达式 → 引擎能存的值。 */
function literalOf(e: Expr | CondExpr): unknown | typeof UNSUPPORTED {
  switch (e.kind) {
    case "string": return e.value;
    case "number": return e.value;
    case "bool": return e.value;
    case "null": return null;
    case "array": {
      const out: unknown[] = [];
      for (const it of e.items) {
        const v = literalOf(it);
        if (v === UNSUPPORTED) return UNSUPPORTED;
        out.push(v);
      }
      return out;
    }
    case "object": {
      const out: Record<string, unknown> = {};
      for (const f of e.fields) {
        const v = literalOf(f.value);
        if (v === UNSUPPORTED) return UNSUPPORTED;
        out[f.key] = v;
      }
      return out;
    }
    default: return UNSUPPORTED;
  }
}

/** 条件里的操作数字面量。 */
function literalValueOf(e: Expr | CondExpr): string | number | boolean | null {
  const v = literalOf(e);
  if (v === UNSUPPORTED) return null;
  if (typeof v === "string" || typeof v === "number" || typeof v === "boolean" || v === null) {
    return v;
  }
  return null;
}

/** `TypeExpr`（object）→ outputSchema 的字段表。 */
function typeExprToRecord(t: TypeExpr): Record<string, FieldType> {
  if (t.kind !== "object") return {};
  return t.fields;
}

function lastSeg(p: string): string {
  const parts = p.split(".");
  return parts[parts.length - 1] ?? p;
}

/**
 * `elementOf` 右侧是不是字面量元组。
 *
 * `right` 的类型是 `readonly Expr[] | FieldRef`，而 `Array.isArray` 只把
 * `any[]` 收窄，对 `readonly T[]` 不收窄 —— 所以自己写一个。
 */
function isTuple(r: readonly Expr[] | { readonly path: string }): r is readonly Expr[] {
  return Array.isArray(r);
}

/** 对外入口。 */
export function lowerFlow(file: FlowFile, opts: LowerOptions): LowerResult {
  return new Lowerer(opts, opts.checked.types).run(file);
}
