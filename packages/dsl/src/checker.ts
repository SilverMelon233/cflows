/**
 * `.flow` 的类型检查器。
 *
 * ## 它做什么
 *
 * 输入 AST，产出**字段 → 类型**的全表，并在过程中拒绝：
 *
 *   - 类型冲突（同一字段被推出两种形状）
 *   - 未知字段（读了没人产出的字段）
 *   - 引用未注册的函数 / helper
 *   - 类型不匹配（把 str 传给要 array 的字段、字面量不符合目标类型…）
 *   - 可空字段参与有序比较却没写 `!`
 *
 * ## 与引擎的关系
 *
 * 这一步的结论必须与 `compileFlow` 一致 —— 后者是最终裁判。差别在于：
 *
 *   这里从 **AST** 检查，能给出**行号与源码片段**
 *   compileFlow 从 **StoredFlow** 检查，是落库前最后一道门
 *
 * 两者规则相同（`fieldKinds` / `sameShape` / 标量比较…），只是输入不同。
 *
 * ## 字段类型从哪来
 *
 * 只有三处**产生**类型，其余都是消费：
 *
 *   input request.x = y     ← 场景契约（body 路径的类型）
 *   调用 f(...)             ← 函数注册表的 outputs
 *   llm.object(returns=)    ← 内联类型
 *   prompt `...`            ← 恒为 str
 *   字面量赋值              ← **不产生类型**（必须已有类型）
 *
 * 最后一条是关键：assign 不声明类型，所以「谁都没定义过字段」是错误 ——
 * 那等于让赋值偷偷定义类型。
 */

import type { FieldType } from "@silvermelon233/cflows-schema";
import { helperTypeOf, helperTypesAll } from "@silvermelon233/cflows-helpers";
import { parseTemplate } from "./template-ast.js";
import { checkTemplate } from "./template-render.js";
import { parseExprCode } from "./parser.js";
import { z as zod } from "zod";
import { typeAtPath, resolveInTable, sameShape, fieldKindName, ignoreNullishField } from "@silvermelon233/cflows-schema";
import { TypeEnv, getBuiltinFn, isBuiltinFn } from "@silvermelon233/cflows-schema";
import { toField } from "@silvermelon233/cflows-engine";
import { checkCond, type CondIssue } from "@silvermelon233/cflows-schema";
import { condAstToStaticCond } from "./eval.js";
import { unencodableIn } from "./cond-encodable.js";
import { fromJsonSchema } from "@silvermelon233/cflows-schema";
import { getFunction } from "@silvermelon233/cflows-engine";
import type { FlowContract } from "@silvermelon233/cflows-schema";
import { isBoolExpr, isLiteralExpr, literalValueOf, nonNullOf } from "./ast.js";

import type {
  AssignStmt,
  CondExpr,
  Expr,
  FieldRef,
  FailStmt,
  FlowFile,
  IfStmt,
  InputStmt,
  Pos,
  Stmt,
  TypeExpr,
} from "./ast.js";

/** 一条类型错误（带源码位置）。 */
export interface CheckError {
  readonly line: number;
  readonly column: number;
  readonly message: string;
  /** 修复建议（可选）。 */
  readonly hint?: string;
}

export interface CheckResult {
  /** 全字段类型表（`input.history`、`output.reply`、`planning.type` …）。 */
  readonly types: ReadonlyMap<string, FieldType>;
  /** 字段 → 产出它的语句（用于错误定位与 lower 时派生根字段）。 */
  readonly producedBy: ReadonlyMap<string, Pos>;
  readonly errors: readonly CheckError[];
}

/** 标量类型（能参与相等比较）。 */
function isScalar(t: FieldType): boolean {
  return (
    t.kind === "str" ||
    t.kind === "int" ||
    t.kind === "float" ||
    t.kind === "bool" ||
    t.kind === "enum"
  );
}

/** 有序比较算子 —— 要求操作数非 null 且是数值。 */
function isOrderingExpr(c: CondExpr): boolean {
  return (
    c.kind === "compare" &&
    (c.op === "gt" || c.op === "gte" || c.op === "lt" || c.op === "lte")
  );
}

/* ══════════════ 检查器 ══════════════ */

class Checker {
  /**
   * 类型环境 —— **唯一的类型事实来源**。
   *
   * 改造前三套表并存（checker 的 types / collectFieldTypes / compile 的
   * producers），三者互不校验。现在统一到 TypeEnv：写入口只有 `declare()`，
   * 冲突检测、可空性合并、不动点迭代都在那一处。
   */
  private readonly env = new TypeEnv();
  /** 兼容旧代码的视图：`types.get(x)` 仍然可用。 */
  private get types(): ReadonlyMap<string, FieldType> {
    return this.env.all();
  }
  /** 宏表：`.flow` 顶层 `helper` 定义。纯文本替换，不产生类型。 */
  private readonly macros = new Map<string, { name: string; params: readonly string[]; body: string }>();
  private readonly producedBy = new Map<string, Pos>();
  private readonly errors: CheckError[] = [];

  /** 场景的「整个请求体」挂到哪个 world 字段（如 `input.history`）。 */
  private readonly inputKey: string;

  constructor(
    private readonly contract?: FlowContract,
    inputKey?: string,
  ) {
    this.inputKey = inputKey ?? "input";
  }

  private err(at: Pos, message: string, hint?: string): void {
    this.errors.push({ line: at.line, column: at.column, message, ...(hint ? { hint } : {}) });
  }

  /* ── 类型表：登记与冲突检测 ── */

  /**
   * 登记一个字段的类型。
   *
   * 同一字段被登记两次时：形状一致就算通过（多个分支产同一字段是正常的），
   * 形状不一致就是**类型冲突** —— 那是必须拒的，否则下游无法确定类型。
   */
  private declare(field: string, t: FieldType, at: Pos): void {
    /*
     * 交给 TypeEnv 做合一与冲突检测 —— 这里只负责把冲突翻译成人话。
     *
     * 与改造前的区别：**不再各写一套比较逻辑**。TypeEnv 是所有消费者
     * （`.flow` 检查 / 引擎推导 / 编译校验）共用的那一张表。
     */
    const conflict = this.env.declare(field, t);
    if (conflict) {
      this.err(
        at,
        `字段类型冲突：${field}`,
        `已有 ${fieldKindName(conflict.previous)}（${this.posOf(field)}），` +
          `此处推出 ${fieldKindName(conflict.incoming)}。` +
          `同一字段在全 flow 只能有一个类型。`,
      );
      return;
    }
    if (!this.producedBy.has(field)) this.producedBy.set(field, at);
  }

  private posOf(field: string): string {
    const p = this.producedBy.get(field);
    return p ? `第 ${p.line} 行` : "别处";
  }

  private lookup(field: string, at: Pos): FieldType | null {
    const t = resolveInTable(this.types, field);
    if (!t) {
      this.err(
        at,
        `未知字段：${field}`,
        `没有任何语句产出它。检查拼写，或先给它赋值。`,
      );
      return null;
    }
    return t;
  }

  /* ── 语句 ── */

  check(file: FlowFile): CheckResult {
    /*
     * 第 0 遍：响应契约先入表。
     *
     * `output.*` 的类型来自**场景响应契约**，不是由 .flow 声明 ——
     * 所以先登记它们，赋值语句才能校验「目标是否有类型」。
     */
    if (this.contract) {
      /*
       * `input` 与 `output` 是**两个隐式端点**：
       *
       *   input.*    整个请求体（由宿主注入 seeds）
       *   output.*   响应字段（由 output 节点产出）
       *
       * 它们都不需要用户声明 —— `.flow` 直接读 `input.xxx.yyy` 即可。
       * 所以这里先把 `input` 整棵树登记进类型表，字段访问才能通过检查。
       */
      this.env.seed("input", this.contract.input);
      this.producedBy.set("input", { line: 0, column: 0 });

      for (const [key, t] of Object.entries(this.contract.output)) {
        /* 契约是**权威来源**：直接 seed，不参与冲突检测 */
        this.env.seed(`output.${key}`, t);
        this.producedBy.set(`output.${key}`, { line: 0, column: 0 });
      }
    }

    /*
     * 第 1 步：**不动点迭代**登记所有产出。
     *
     * 为什么不是「扫一遍」：单遍扫描的结果依赖语句顺序 ——
     *
     *     y = x + 1;      ← x 还没定义，y 的类型推不出来
     *     x = 1;
     *
     * 反复扫到不再变化，就与顺序无关了（这正是编译器的做法）。
     */
    const iter = this.env.fixpoint(() => {
      for (const s of file.stmts) this.collectStmt(s);
    });

    if (!iter.converged) {
      this.err(
        { line: 1, column: 1 },
        `类型推导未收敛（迭代 ${iter.rounds} 轮仍有变化）`,
        `通常是字段之间形成了无法确定的循环依赖，如 a = b; b = a;。`,
      );
    }

    /*
     * 第 2 步：检查所有**读取**。
     *
     * 此时类型表已稳定，读取检查不会因顺序而误报。
     */
    for (const s of file.stmts) this.verifyStmt(s);

    return { types: this.env.all(), producedBy: this.producedBy, errors: this.errors };
  }

  /**
   * 第一遍：登记产出。
   *
   * 只做「谁产出什么类型」，不校验读取 —— 因为读取可能要等到后面的语句
   * 才登记完（`.flow` 的语句顺序不影响依赖）。
   */
  private collectStmt(s: Stmt): void {
    switch (s.kind) {
      case "input":
        this.collectInput(s);
        return;
      case "assign":
        this.collectAssign(s);
        return;
      case "if":
        for (const b of s.branches) for (const x of b.body) this.collectStmt(x);
        return;
      case "fail":
        /* fail 不产出字段 */
        return;
      case "helper":
        /*
         * 宏不产出字段、不参与类型 —— 它是纯文本替换。
         * 宏体在**调用点**展开检查（见 template-render 的 checkTemplate）。
         */
        this.macros.set(s.name, { name: s.name, params: s.params, body: s.body });
        return;
    }
  }

  private collectInput(s: InputStmt): void {
    if (!this.contract) {
      this.err(s.pos, `场景没有输入契约，无法确定 ${s.field} 的类型`);
      return;
    }

    /*
     * ## 两种 input 语义
     *
     * 场景有一个 `inputKey`（如 `input.history`）—— 它是「整个请求体
     * 挂到哪个 world 字段」。所以最常见的写法是：
     *
     *     input request.history        ← body 整体 → world 的 request.history
     *                                     类型 = 契约的 input 根
     *
     * 显式指定 body 路径时（`input request.students = students`）才是
     * 「从 body 里取某个子字段」：
     *
     *     input request.students = students   ← body.students → request.students
     *
     * 两者的区别：**没有 bodyPath 且字段名等于 inputKey** 时用整个契约。
     */
    const isWholeBody = s.bodyPath === undefined && s.field === this.inputKey;

    if (isWholeBody) {
      this.declare(s.field, this.contract.input, s.pos);
      return;
    }

    /* 否则按 body 路径查子字段 */
    const bodyPath = s.bodyPath ?? s.field.replace(/^request\./, "");
    const t = typeAtPath(this.contract.input, bodyPath);
    if (!t) {
      this.err(
        s.pos,
        `请求体里没有字段 ${bodyPath}`,
        `input 有两种用法：\n` +
          `    input ${this.inputKey}                 （整个请求体）\n` +
          `    input request.stuId = stuId           （body 的子字段）`,
      );
      return;
    }
    this.declare(s.field, t, s.pos);
  }

  /**
   * 赋值语句的产出类型。
   *
   * 右侧决定一切：
   *
   *   调用 f(...)           → 函数的输出类型（单输出取唯一键，多输出按左侧顺序）
   *   llm.object(returns=)  → 内联类型
   *   prompt `...`          → str
   *   llm.text(...)         → str
   *   字面量 / 字段引用      → **不产生类型**（必须已存在）
   */
  private collectAssign(s: AssignStmt): void {
    const v = s.value;

    /* 条件表达式赋值（`ok = a > 0`）→ bool */
    if (isBoolExpr(v)) {
      for (const t of s.targets) this.declare(t.path, { kind: "bool" }, t.pos);
      return;
    }

    /* 模板 → str */
    if (v.kind === "template") {
      for (const t of s.targets) this.declare(t.path, { kind: "str" }, t.pos);
      return;
    }

    /* 函数调用 */
    if (v.kind === "call") {
      this.collectCall(s, v);
      return;
    }

    /*
     * 字面量 → **产生类型**（编译器语义：每个表达式都有类型）。
     *
     * 改造前这里是 `declareIfKnown`（只在目标已有类型时校验，绝不新建），
     * 后果是 `x = 1; x = "s";` 两条赋值都不登记类型 —— 冲突检测形同虚设，
     * 报出来的还是「目标字段没有类型」这种莫名其妙的话。
     *
     * 现在 `x = 1` 让 x 是 int、`x = "s"` 推出 str，两者在 `declare()`
     * 里合一失败 → 正确报「字段类型冲突」。
     */
    if (v.kind === "string") {
      for (const t of s.targets) this.declare(t.path, { kind: "str" }, t.pos);
      return;
    }
    if (v.kind === "number") {
      const t: FieldType = Number.isInteger(v.value)
        ? { kind: "int" }
        : { kind: "float" };
      for (const x of s.targets) this.declare(x.path, t, x.pos);
      return;
    }
    if ((v as { kind: string }).kind === "bool") {
      for (const t of s.targets) this.declare(t.path, { kind: "bool" }, t.pos);
      return;
    }
    if (v.kind === "array") {
      /*
       * 数组字面量：元素类型优先**从目标字段的已有类型**取（期望类型），
       * 取不到才新建类型变量。
       *
       * 期望类型传播是编译器的标准做法，在 `.flow` 里尤其重要 ——
       * 因为空数组本身推不出元素类型：
       *
       *     if ... { cases = case.search(...); }    ← cases: array<{...}>
       *     else   { cases = []; }                   ← 必须继承上面那个 array<{...}>
       *
       * 不做传播的话 `[]` 会产生一个新变量，与已有类型合一失败 →
       * 误报「类型冲突」（实测 reply_planned 的 cases / memories）。
       */
      const at = `${v.pos.line}:${v.pos.column}`;
      const own = v.items.length === 0
        ? null
        : this.inferArrayElem(v);
      for (const t of s.targets) {
        const want = resolveInTable(this.types, t.path);
        const items = own
          ?? (want?.kind === "array" ? want.items : null)
          ?? this.env.varAt(`arr:${at}`, "array 的元素类型");
        this.declare(t.path, { kind: "array", items: items as FieldType }, t.pos);
      }
      return;
    }
    if (v.kind === "object") {
      /* object 字面量的字段类型逐个推出；推不出的字段用类型变量 */
      const fields: Record<string, FieldType> = {};
      for (const f of v.fields) {
        const ft = this.inferLiteral(f.value);
        fields[f.key] = (ft ??
          this.env.varAt(`obj:${v.pos.line}:${v.pos.column}:${f.key}`, `object 字段 ${f.key}`)) as FieldType;
      }
      for (const t of s.targets) this.declare(t.path, { kind: "object", fields }, t.pos);
      return;
    }
    if (v.kind === "null") {
      /*
       * `x = null` —— null 的「类型」是「任意可空类型」，本身无法确定。
       * 不登记：交给目标已有类型（如契约里的可空字段）去约束。
       */
      return;
    }

    /*
     * 其余表达式（字段引用 / 算术 / 索引 / 拼接 / attr …）：
     * **推导它的类型并登记**。
     *
     * `y = x` 这种「纯搬运」以前完全不登记，所以 `y` 永远没有类型。
     * 现在按编译器语义：赋值语句的产出类型就是右值的类型。
     * 右值此刻推不出（x 还没定义）时返回 null，留给下一轮迭代 ——
     * 这正是「顺序无关」的来源。
     */
    const inferred = this.exprType(v);
    if (!inferred) return;
    for (const t of s.targets) this.declare(t.path, inferred, t.pos);
  }

  /**
   * 字面量赋值时**只在目标已存在时**校验形状，绝不新建类型。
   *
   * 这与 `declare` 的区别：`declare` 会登记新类型（那是生产者的事），
   * 这里只对已有类型做一致性检查。
   */
  private declareIfKnown(field: string, literalType: FieldType, at: Pos): void {
    const prev = resolveInTable(this.types, field);
    if (!prev) return; /* 留给 verify 报「未知字段」 */
    if (!sameShape(ignoreNullishField(prev), ignoreNullishField(literalType))) {
      this.err(
        at,
        `字面量类型不符：${field}`,
        `${field} 是 ${fieldKindName(prev)}，这里给的是 ${fieldKindName(literalType)}。`,
      );
    }
  }

  private collectCall(s: AssignStmt, v: Extract<Expr, { kind: "call" }>): void {
    /*
     * **内建函数**（`len` / `subsetOf`）—— 与 `<>`/`++` 同层。
     *
     * 它们不在函数注册表里（那是宿主的业务函数），也不需要注册。
     * 返回类型静态可知 → 直接 declare。
     */
    const builtin = getBuiltinFn(v.fn);
    if (builtin) {
      for (const t of s.targets) this.declare(t.path, builtin.ret, t.pos);
      return;
    }

    /*
     * `llm.*` 是**内建形态**，不在函数注册表里。
     * 必须在 getFunction 之前处理，否则会报「未注册的函数」。
     */
    if (v.fn === "llm.object") {
      const ret = v.args.find((a) => a.name === "returns");
      const ns = s.targets[0];
      if (!ns) {
        this.err(v.pos, "llm.object 必须赋给一个字段（作为命名空间）");
        return;
      }
      if (!ret) {
        this.err(v.pos, "llm.object 缺少 returns= 参数", "用它声明输出的字段形状。");
        return;
      }
      this.declareObjectNs(ns.path, ret.value as unknown as TypeExpr, ret.pos);
      return;
    }

    if (v.fn === "llm.text") {
      /* 文本模式：产出一段 str */
      for (const t of s.targets) this.declare(t.path, { kind: "str" }, t.pos);
      return;
    }

    const spec = getFunction(v.fn);
    if (!spec) {
      this.err(
        v.pos,
        `未注册的函数：${v.fn}`,
        `可用函数见 GET /api/v1/code/functions`,
      );
      return;
    }

    const outKeys = Object.keys(spec.outputs);

    /*
     * 投影：`f(...).block` —— 只取一个输出键。
     */
    if (v.project) {
      const schema = spec.outputs[v.project];
      if (!schema) {
        this.err(
          v.pos,
          `函数 ${v.fn} 没有输出 ${v.project}`,
          `可用输出：${outKeys.join(", ")}`,
        );
        return;
      }
      const t = toField(schema as never);
      if (t) for (const x of s.targets) this.declare(x.path, t, x.pos);
      return;
    }

    /*
     * 多输出解包：左侧每个名字必须等于函数的一个输出键。
     *
     * 有这条约束，顺序就不重要 —— 写错名字立刻报错。
     */
    if (s.targets.length > 1 || outKeys.length === 1) {
      if (s.targets.length !== outKeys.length) {
        this.err(
          s.pos,
          `输出个数不符：${v.fn} 有 ${outKeys.length} 个输出（${outKeys.join(", ")}），这里接了 ${s.targets.length} 个`,
        );
        return;
      }
      /* 按名字匹配（不用位置对应，避免顺序依赖） */
      for (const target of s.targets) {
        const key = outKeys.find((k) => k === lastSeg(target.path)) ?? null;
        if (!key) {
          this.err(
            target.pos,
            `${v.fn} 没有输出 ${lastSeg(target.path)}`,
            `可用输出：${outKeys.join(", ")}（左侧名字必须与输出键同名）。` +
              `要写到别的字段，用投影：f(...).${lastSeg(target.path)}`,
          );
          continue;
        }
        const t = toField(spec.outputs[key]! as never);
        if (t) this.declare(target.path, t, target.pos);
      }
      return;
    }
  }

  /** `llm.object` 的 returns：把内联类型展开成 `ns.<key>`。 */
  private declareObjectNs(ns: string, t: TypeExpr, at: Pos): void {
    if (t.kind !== "object") {
      this.err(at, `llm.object 的 returns 必须是 object 类型`, `当前是 ${fieldKindName(t)}`);
      return;
    }
    for (const [key, ft] of Object.entries(t.fields)) {
      this.declare(`${ns}.${key}`, ft, at);
    }
  }

  /** 数组字面量里元素的公共类型（不一致时返回 null）。 */
  private inferArrayElem(v: Extract<Expr, { kind: "array" }>): FieldType | null {
    if (v.items.length === 0) return null; /* 空数组推不出元素类型 */
    let acc: FieldType | null = null;
    for (const it of v.items) {
      const t = this.inferLiteral(it);
      if (!t) return null;
      if (!acc) { acc = t; continue; }
      if (!sameShape(ignoreNullishField(acc), ignoreNullishField(t))) return null;
    }
    return acc;
  }

  /** 字面量表达式的类型（推不出返回 null）。 */
  private inferLiteral(e: Expr): FieldType | null {
    switch (e.kind) {
      case "string": return { kind: "str" };
      case "number": return Number.isInteger(e.value) ? { kind: "int" } : { kind: "float" };
      case "bool": return { kind: "bool" };
      case "null": return null;
      case "array": {
        const elem = this.inferArrayElem(e);
        return elem ? { kind: "array", items: elem } : null;
      }
      case "object": {
        const fields: Record<string, FieldType> = {};
        for (const f of e.fields) {
          const t = this.inferLiteral(f.value);
          if (!t) return null;
          fields[f.key] = t;
        }
        return { kind: "object", fields };
      }
      default: return null;
    }
  }

  /* ── 第二遍：校验读取 ── */

  private verifyStmt(s: Stmt): void {
    switch (s.kind) {
      case "input":
        return;
      case "assign":
        this.verifyAssign(s);
        return;
      case "if":
        for (const b of s.branches) {
          if (b.cond) this.verifyCond(b.cond);
          for (const x of b.body) this.verifyStmt(x);
        }
        return;
      case "fail":
        this.verifyFail(s);
        return;
      case "helper":
        /* 宏体在调用点展开检查，这里不单独检查 */
        return;
    }
  }

  private verifyAssign(s: AssignStmt): void {
    /*
     * 目标必须已有类型。
     *
     * 这里的「已有」现在几乎总是成立 —— 因为第一遍的不动点迭代**已经**
     * 把字面量 / 表达式推出类型并登记了。真正会落到这条错误的是：
     *
     *   · `null`（它本身没有类型，要靠目标已有类型约束）
     *   · 类型变量解不出来（如 `x = [];` 且没人用 x 的元素）
     *   · `llm.object` 的命名空间（类型在子字段上，见下）
     *
     * 例外：`planning = llm.object(returns={...})` 里 `planning` 本身
     * 没有类型，类型在 `planning.tags` 等子字段上 —— 那是合法的。
     */
    const isNamespace =
      !isBoolExpr(s.value) &&
      s.value.kind === "call" &&
      s.value.fn === "llm.object";

    for (const t of s.targets) {
      if (isNamespace) continue;
      const ty = resolveInTable(this.types, t.path);
      if (!ty) {
        this.err(
          t.pos,
          `目标字段没有类型：${t.path}`,
          `assign 不声明类型。要定义新字段，用 input / 函数调用 / llm.object；` +
            `要写响应字段，确保场景契约里有它。`,
        );
      }
    }

    const v = s.value;

    /*
     * 布尔表达式作为**值**（`ok = len(x) > 0`）：
     *
     * 这里**不能**调 `verifyCond` —— 那个函数带「必须能落进 `Cond`
     * （存储形态）」的检查，那是 **`if` 条件**专属的约束。
     *
     * 赋值的右侧是**立即求值**的普通表达式（lower 成 `assign` + `expr`），
     * 因此函数调用、算术都完全合法。只校验内部（字段存在、类型正确）。
     */
    if (isBoolExpr(v)) {
      this.verifyExpr(v);
      return;
    }

    switch (v.kind) {
      case "template":
        this.verifyTemplate(v);
        return;
      case "call":
        this.verifyCall(v);
        return;
      case "field":
        this.lookup(v.path, v.pos);
        return;
      case "array":
        for (const it of v.items) this.verifyExpr(it);
        return;
      case "object":
        for (const f of v.fields) this.verifyExpr(f.value);
        return;
      default:
        return;
    }
  }

  /**
   * 递归校验一个表达式：字段存在、调用合法、内部表达式递归。
   *
   * ## 为什么要覆盖全部节点
   *
   * 早先这里只处理 `field` / `array` / `object`，于是**调用、算术、
   * 比较里的东西完全没被检查** —— `len(input.n)` 这种参数类型错误
   * 能一路通过编译，直到运行期才表现为 `0`。
   *
   * 现在条件也是 `Expr`，`verifyCompare` 会调它校验两侧，所以必须
   * 完整递归。**不做类型判定**（那是 `exprType` 的事），只负责
   * 「里面的每个字段都存在、每个调用都合法」。
   */
  private verifyExpr(e: Expr): void {
    switch (e.kind) {
      case "field":
        this.lookup(e.path, e.pos);
        return;

      case "array":
        for (const x of e.items) this.verifyExpr(x);
        return;

      case "object":
        for (const f of e.fields) this.verifyExpr(f.value);
        return;

      case "call":
        this.verifyCall(e);
        return;

      case "template":
        this.verifyTemplate(e);
        return;

      case "arith":
      case "concat":
        this.verifyExpr(e.left);
        this.verifyExpr(e.right);
        return;

      case "index":
        this.verifyExpr(e.target);
        this.verifyExpr(e.index);
        return;

      case "slice":
        this.verifyExpr(e.target);
        if (e.start) this.verifyExpr(e.start);
        if (e.end) this.verifyExpr(e.end);
        return;

      case "attr":
        this.verifyExpr(e.target);
        return;

      case "not":
        this.verifyExpr(e.inner);
        return;

      case "and":
      case "or":
        for (const x of e.items) this.verifyExpr(x);
        return;

      case "compare":
        this.verifyExpr(e.left);
        this.verifyExpr(e.right);
        return;

      case "elementOf":
        this.verifyExpr(e.left);
        if (Array.isArray(e.right)) {
          for (const x of e.right as readonly Expr[]) this.verifyExpr(x);
        } else {
          this.lookup((e.right as { readonly path: string }).path, e.pos);
        }
        return;

      case "isEmpty":
        this.verifyExpr(e.left);
        return;

      default:
        /* 字面量（string / number / bool / null）—— 无需校验 */
        return;
    }
  }

  /**
   * 模板类型检查 —— **作用域感知**。
   *
   * 用 `checkTemplateTypes` 而不是 `variableRefsIn`：
   * 后者对 `#each` 内的裸名字一律放行（因为不做作用域追踪），
   * 于是 `{{fileNmae}}` 这类拼写错误查不出来。
   */
  private verifyTemplate(v: Extract<Expr, { kind: "template" }>): void {
    /* 声明的别名 */
    const aliases = new Map<string, FieldType>();
    for (const f of v.format) {
      this.verifyExpr(f.value);
      const t = this.exprType(f.value);
      if (t) aliases.set(f.name, t);
    }

    /*
     * 用新的模板检查器（`${...}` 语法）。
     *
     * `checkTemplateTypes` 是给 Handlebars 语法用的旧检查器；
     * 现在模板正文是 `.flow` 的 `${...}`，用 `checkTemplate`。
     */
    const tpl = parseTemplate(v.body);
    if (tpl.ast) {
      const tplIssues = checkTemplate(
        tpl.ast.nodes,
        {
          typeOf: (code, env) => {
            const t = this.evalTemplateExprType(code, env, aliases);
            if (t) return { name: fieldKindName(t), scalar: isScalar(t), raw: t };
            /*
             * 推不出类型 —— 可能是「字段不存在」或「表达式太复杂」。
             *
             * 如果这段代码解析成功、只是字段查不到，报「未知字段」更准确；
             * 这里用一个哨兵让 checkTemplate 知道「是解析不出，不是类型错」。
             */
            return null;
          },
          evalExpr: () => undefined, /* 编译期不求值 */
          /*
           * 条件语义检查 —— 与 `.flow` 的 `if` 语句共用 `engine/cond-check.ts`。
           *
           * 关键：模板里的 `${if a > 0 {}}`（a 可空）会**和 if 语句报同一个错**，
           * 而不是静默通过、运行期恒假。
           */
          checkCond: (code) => this.checkTemplateCond(code, aliases),
          /* 宏表：检查时会把宏展开，用调用点的实参类型检查宏体 */
          macros: this.macros,
        },
        v.pos,
      );
      for (const i of tplIssues) this.err({ line: i.line, column: i.column }, i.message, i.hint);
      return;
    }

    /*
     * 模板解析失败 —— 直接报错，**不回退**到任何旧检查器。
     *
     * 以前这里回退到 Handlebars 版的 `checkTemplateTypes`，但那套 parser
     * 读不懂 `${...}` 语法，只会产出一堆无关的报错。模板语法现在就一种，
     * 解析失败本身就是真错误（括号没配平 / 块标签写错），如实报出来即可。
     */
    this.err(
      v.pos,
      "模板解析失败",
      (tpl.errors ?? []).slice(0, 3).map((e) => `第 ${e.line} 行：${e.message}`).join("\n") ||
        undefined,
    );
  }

  /**
   * 求模板插值里一段代码的类型。
   *
   * 复用 `.flow` 的表达式 parser（`parseExprCode`）—— 所以
   * `${joinLines(x)}` / `${a > b}` 与 `.flow` 语句里的表达式
   * **完全同一套规则**。
   *
   * `env` 是 `for` 绑定的局部变量（名字 → 类型名）。
   */
  /**
   * 模板里 `${if cond}` 的**语义检查**。
   *
   * 把条件翻译成 `Cond` 后交给 `engine/cond-check.ts` —— 与 `.flow` 的
   * `if` 语句走**完全相同**的规则：
   *
   *   - 可空字段参与有序比较必须写 `a!`
   *   - 算子只适用于特定字段类型（`gt` 只认数值、`elementOf` 只认 array/map）
   *   - 非可空字段写 `== null` 恒假
   *   - 字面量必须在 enum 的取值域内
   *
   * 翻译不成 `Cond` 的情况（`len(xs) > 0` 这种含函数调用的比较）
   * 直接跳过 —— 那类条件没有「字段 + 算子」形态，语义由 `typeOf` 覆盖。
   */
  private checkTemplateCond(
    code: string,
    aliases: ReadonlyMap<string, FieldType>,
  ): { message: string; hint?: string }[] {
    const parsed = parseExprCode(code);
    if (!parsed.expr || !isBoolExpr(parsed.expr)) return [];

    const cond = condAstToStaticCond(parsed.expr);
    if (!cond) return [];

    const resolve = (path: string): FieldType | null => {
      const seg = path.split(".")[0]!;
      const alias = aliases.get(seg);
      if (alias) return typeAtPath(alias, path.split(".").slice(1).join("."));
      return resolveInTable(this.types, path);
    };

    /*
     * `z3Encodable: false` —— 模板是立即求值，不经过 z3 编码。
     *
     * 所以 `eq`/`ne` 不受「只比较标量」这条限制：`${if course != null}`
     * 判一个对象是否为空是完全合法的。但**语义**约束照旧检查：
     * 有序比较只认数值、`elementOf` 只认容器、可空字段必须 `a!`。
     */
    return checkCond(cond, resolve, { z3Encodable: false }).map((i) => describeCondIssue(i));
  }

  private evalTemplateExprType(
    code: string,
    env: Readonly<Record<string, { readonly name: string; readonly raw?: unknown }>>,
    aliases: ReadonlyMap<string, FieldType>,
  ): FieldType | null {
    const parsed = parseExprCode(code);
    if (!parsed.expr) return null;

    const typeOfField = (path: string): FieldType | null => {
      /* 局部变量优先 */
      const seg = path.split(".")[0]!;
      const local = env[seg];
      if (local) {
        const base = nameToFieldType(local.name);
        return base ? typeAtPath(base, path.split(".").slice(1).join(".")) : null;
      }
      /* 别名 */
      const alias = aliases.get(seg);
      if (alias) return typeAtPath(alias, path.split(".").slice(1).join("."));
      /* 全局字段 */
      return resolveInTable(this.types, path);
    };

    const helperRet = (name: string): FieldType | null => {
      const ht = helperTypeOf(name);
      if (!ht) return null;
      try {
        return fromJsonSchema(zod.toJSONSchema(ht.returns as never, { io: "output" }) as unknown);
      } catch {
        return null;
      }
    };

    return this.typeOfAst(parsed.expr, typeOfField, helperRet, env, aliases);
  }

  /** 递归推导 `.flow` 表达式 AST 的类型。 */
  private typeOfAst(
    e: Expr | CondExpr,
    typeOfField: (path: string) => FieldType | null,
    helperRet: (name: string) => FieldType | null,
    env: Readonly<Record<string, { readonly name: string; readonly raw?: unknown }>>,
    aliases: ReadonlyMap<string, FieldType>,
  ): FieldType | null {
    /*
     * `bool` 既是值也是条件，类型都是 bool。
     *
     * 必须放在 `isCondExpr` 之前 —— 后者是 `v is CondExpr` 类型守卫，
     * 而 `CondExpr` 含 `BoolLitExpr`，先判会把它从 else 分支里排除掉。
     */
    if (e.kind === "bool") return { kind: "bool" };
    /* 其余条件表达式（比较 / 逻辑 / 集合）→ bool */
    if (isBoolExpr(e)) return { kind: "bool" };

    switch (e.kind) {
      case "string": return { kind: "str" };
      case "number": return Number.isInteger(e.value) ? { kind: "int" } : { kind: "float" };
      case "null": return null;
      case "field": {
        /*
         * `for doc in docs` 里 `doc.refId` 的 `doc` 是局部变量。
         * 它的类型从 `env` 拿（名字 → 类型名），再沿路径下钻。
         */
        const seg = e.path.split(".")[0]!;
        const localType = env[seg];
        if (localType) {
          /* 用 raw 精确下钻（名字字符串可能是没法解析的内联结构） */
          const base = (localType.raw as FieldType | undefined) ?? nameToFieldType(localType.name);
          if (base) return typeAtPath(base, e.path.split(".").slice(1).join("."));
        }
        return typeOfField(e.path);
      }
      case "array": {
        if (e.items.length === 0) return null;
        const first = this.typeOfAst(e.items[0]!, typeOfField, helperRet, env, aliases);
        return first ? { kind: "array", items: first } : null;
      }
      case "object": return null;
      case "template": return { kind: "str" };
      case "attr": {
        /*
         * `expr.field` —— 在已求值的结果上取字段。
         *
         * 结果类型 `T?`：中间任意一步为 null 就取不到。
         */
        const t = this.typeOfAst(e.target, typeOfField, helperRet, env, aliases);
        if (!t) return null;
        const inner = typeAtPath(t, e.field);
        return inner ? { ...inner, nullish: true } : null;
      }

      case "index": {
        /*
         * `arr[i]` —— 结果类型 `T?`。
         *
         * 索引**永远可能取不到**（越界 / arr 为 null），所以是可空的。
         * 只有 array 能索引；map 请用字段访问 `m.key`。
         */
        const t = this.typeOfAst(e.target, typeOfField, helperRet, env, aliases);
        if (!t) {
          this.err(e.pos, `索引的目标无法解析`, e.target.kind === "field" ? e.target.path : undefined);
          return null;
        }
        if (t.kind !== "array") {
          this.err(
            e.pos,
            `只有数组能用 \`[]\` 索引`,
            `实际是 ${fieldKindName(t)}`,
          );
          return null;
        }
        /* 下标必须是数值 */
        const idx = this.typeOfAst(e.index, typeOfField, helperRet, env, aliases);
        if (idx && idx.kind !== "int" && idx.kind !== "float") {
          this.err(e.pos, `数组下标必须是数值`, `实际是 ${fieldKindName(idx)}`);
        }
        return { ...t.items, nullish: true };
      }

      case "slice": {
        /*
         * `arr[a:b]` —— 结果类型 `array<T>`（**非可空**）。
         *
         * 越界 / 空范围 / arr 为 null 都返回 `[]`，所以永远有值。
         * 只有 array 支持切片（map 没有顺序）。
         */
        const t = this.typeOfAst(e.target, typeOfField, helperRet, env, aliases);
        if (!t) {
          this.err(e.pos, `切片的目标无法解析`);
          return null;
        }
        if (t.kind !== "array") {
          this.err(
            e.pos,
            `只有数组能切片`,
            `实际是 ${fieldKindName(t)}`,
          );
          return null;
        }
        for (const bound of [e.start, e.end]) {
          if (!bound) continue;
          const b = this.typeOfAst(bound, typeOfField, helperRet, env, aliases);
          if (b && b.kind !== "int" && b.kind !== "float") {
            this.err(e.pos, `切片下标必须是数值`, `实际是 ${fieldKindName(b)}`);
          }
        }
        return { kind: "array", items: t.items };
      }

      case "concat": {
        /*
         * `<>` 只能拼字符串，`++` 只能拼数组。
         *
         * ## 为什么两侧类型必须完全一致（尤其 `++`）
         *
         * `array<int> ++ array<str>` 若放行，结果类型该是什么？
         * 无论选哪个，都会有一侧元素被静默当成另一种类型 —— 那是隐式转换。
         *
         * 所以要求**元素类型完全一致**（`sameShape`，含 enum 取值集合）。
         */
        const l = this.typeOfAst(e.left, typeOfField, helperRet, env, aliases);
        const r = this.typeOfAst(e.right, typeOfField, helperRet, env, aliases);

        if (!l || !r) {
          this.err(e.pos, `拼接的操作数类型无法解析`, `左侧 ${l ? fieldKindName(l) : "未知"}，右侧 ${r ? fieldKindName(r) : "未知"}`);
          return null;
        }

        if (e.op === "<>") {
          /* 字符串拼接 */
          if (l.kind !== "str" || r.kind !== "str") {
            this.err(
              e.pos,
              `\`<>\` 只能拼接字符串`,
              `两侧都是 str 才能用 \`<>\`（实际 ${fieldKindName(l)} 与 ${fieldKindName(r)}）。数组请用 \`++\`。`,
            );
            return null;
          }
          return { kind: "str" };
        }

        /* 数组拼接：两侧都必须是数组，且元素类型一致 */
        if (l.kind !== "array" || r.kind !== "array") {
          this.err(
            e.pos,
            `\`++\` 只能拼接数组`,
            `两侧都是 array 才能用 \`++\`（实际 ${fieldKindName(l)} 与 ${fieldKindName(r)}）。字符串请用 \`<>\`。`,
          );
          return null;
        }
        /*
         * 元素类型必须一致 —— 这里正是**类型变量求解**的地方。
         *
         *     x = [];          →  x : array<?1>
         *     y = x ++ [1];    →  要求 ?1 与 int 一致 → ?1 := int
         *
         * 所以先尝试合一（会把未定变量绑到具体类型），再判形状。
         * 直接 `sameShape` 是不够的：`?1` 与 `int` 形状不同，会被误报成冲突。
         */
        const items = this.env.unifyTypes(l.items, r.items);
        if (!items.ok) {
          this.err(
            e.pos,
            "`++` 两侧的数组元素类型必须一致",
            `左侧是 ${fieldKindName(l.items)}，右侧是 ${fieldKindName(r.items)}` +
              `（${items.error.reason}）。`,
          );
          return null;
        }
        return { kind: "array", items: items.type as FieldType };
      }

      case "arith": {
        /*
         * 算术：结果恒为数值。
         *
         * 操作数必须都是数值 —— `"a" + 1` 这类在编译期就拒，
         * 与「`a > b` 只认数值」的规则一致。
         */
        const l = this.typeOfAst(e.left, typeOfField, helperRet, env, aliases);
        const r = this.typeOfAst(e.right, typeOfField, helperRet, env, aliases);
        const numeric = (t: FieldType | null): boolean =>
          !!t && (t.kind === "int" || t.kind === "float");

        if (!numeric(l) && e.left.kind !== "number") {
          this.err(e.pos, `算术运算的左侧必须是数值`, `实际是 ${l ? fieldKindName(l) : "未知"}`);
        }
        if (!numeric(r) && e.right.kind !== "number") {
          this.err(e.pos, `算术运算的右侧必须是数值`, `实际是 ${r ? fieldKindName(r) : "未知"}`);
        }

        /*
         * 结果类型：
         *
         *   `//` / `%`  → 恒为 int（整除与取模不产生小数）
         *   `/`         → float（除非两边都是 int 且能整除，但静态分不清）
         *   `**`        → float（负指数会产生小数）
         *   其余        → 有 float 参与则 float，否则 int
         */
        if (e.op === "//" || e.op === "%") return { kind: "int" };
        const floatish =
          l?.kind === "float" || r?.kind === "float" || e.op === "/" || e.op === "**";
        return { kind: floatish ? "float" : "int" };
      }
      case "call": {
        /*
         * 函数调用的类型，优先级：
         *   0. **内建函数**（`len` / `subsetOf`）—— 静态返回类型
         *   1. 注册函数的输出（单输出取唯一键，投影取指定键）
         *   2. helper 的 returns
         */
        const b = getBuiltinFn(e.fn);
        if (b) return b.ret;

        if (e.project) {
          const spec = getFunction(e.fn);
          const out = spec?.outputs[e.project];
          if (out) return toField(out as never);

          /*
           * helper 返回对象时的投影：`currentLine(x).time`。
           *
           * 注册函数有 `outputs[e.project]`，helper 没有 —— 它的 returns
           * 就是一个 object schema，按 `project` 下钻即可。
           *
           * 这里**不做通用 attr/get**：那种 helper 的 returns 只能是 any，
           * 会让整条类型链断掉（项目明令禁止）。所以每种取字段的需求都
           * 由专用 helper 提供，投影只是「取 helper 返回对象的字段」。
           */
          const h = helperRet(e.fn);
          if (h) return typeAtPath(h, e.project);
          return null;
        }
        const helper = helperRet(e.fn);
        if (helper) return helper;
        const spec = getFunction(e.fn);
        if (!spec) return null;
        const keys = Object.keys(spec.outputs);
        if (keys.length !== 1) return null;
        return toField(spec.outputs[keys[0]!] as never);
      }
    }
  }

  private nearestField(field: string): string | undefined {
    /* 按根段找最相近的已登记字段 */
    const root = field.split(".")[0]!;
    for (const k of this.types.keys()) {
      if (k.split(".")[0] === root) return `是不是 ${k}？`;
    }
    return undefined;
  }

  /**
   * 调用：参数名必须存在、参数类型必须匹配、helper 参数也要校验。
   *
   * 函数走注册表的 `inputs`，helper 走 `helperTypeOf`。
   */
  private verifyCall(v: Extract<Expr, { kind: "call" }>): void {
    /* llm.* 是内建形态，参数不做函数签名校验（只需内部表达式合法） */
    if (v.fn.startsWith("llm.")) {
      for (const a of v.args) {
        if (a.name === "returns") continue; /* 类型表达式，不是值 */
        this.verifyExpr(a.value);
      }
      return;
    }

    /*
     * **内建函数**（`len` / `subsetOf`）—— 与 `<>` / `++` 同层，
     * 不在宿主的函数注册表里，也没有 helper 的 returns 声明。
     *
     * 它们的实参是**位置**的（`len(x)`、`subsetOf(xs, allowed)`），
     * 类型校验交给各自的 `checkArgs`。
     */
    const builtin = getBuiltinFn(v.fn);
    if (builtin) {
      for (const a of v.args) this.verifyExpr(a.value);
      const inferred = [...v.args]
        .sort((a, b) => Number(a.name) - Number(b.name))
        .map((a) => this.exprType(a.value));
      /*
       * 有参数推不出类型时不校验 —— 宁可漏报也不要误报。
       * （表达式本身已在上面 verifyExpr 过，内部错误照样会报。）
       */
      if (inferred.every((t): t is FieldType => t !== null)) {
        const bad = builtin.checkArgs(inferred);
        if (bad) this.err(v.pos, bad);
      }
      return;
    }

    const spec = getFunction(v.fn);

    if (!spec) {
      /* 可能是 helper（helper 不产生节点，只做值变换） */
      const ht = helperTypeOf(v.fn) ?? helperTypesAll().get(v.fn);
      if (!ht) {
        this.err(v.pos, `未知函数或 helper：${v.fn}`);
        return;
      }
      this.verifyHelperArgs(v);
      return;
    }

    for (const a of v.args) {
      const schema = spec.inputs[a.name];
      if (!schema) {
        this.err(
          a.pos,
          `函数 ${v.fn} 没有参数 ${a.name}`,
          `可用参数：${Object.keys(spec.inputs).join(", ")}`,
        );
        continue;
      }
      this.verifyArgAgainst(a.value, toField(schema as never) ?? null, a.pos, `${v.fn} 的参数 ${a.name}`);
    }

    /* 必填参数不能漏 */
    for (const [name, schema] of Object.entries(spec.inputs)) {
      const t = toField(schema as never);
      const required = t !== null && t.nullish !== true;
      if (required && !v.args.some((a) => a.name === name)) {
        this.err(v.pos, `${v.fn} 缺少必填参数 ${name}`);
      }
    }
  }

  private verifyHelperArgs(v: Extract<Expr, { kind: "call" }>): void {
    /*
     * helper 的参数是**位置**的，但 `.flow` 里我们用关键字形式调用
     * （`joinLines(lines)` 只有一个参数时不写名字也一样）。
     *
     * 这里只检查「引用的字段存在」，参数类型校验留给引擎的 helper-check
     * （它对 helper 的 args/returns 有完整规则）。
     */
    for (const a of v.args) this.verifyExpr(a.value);
  }

  private verifyArgAgainst(e: Expr, want: FieldType | null, at: Pos, what: string): void {
    /* 先校验表达式内部 */
    this.verifyExpr(e);

    if (!want) return;
    const got = this.exprType(e);
    if (!got) return; /* 推不出：不误报 */

    if (!sameShape(ignoreNullishField(got), ignoreNullishField(want))) {
      this.err(
        at,
        `${what} 类型不符`,
        `要 ${fieldKindName(want)}，实际 ${fieldKindName(got)}。`,
      );
    }
  }

  /**
   * 求一个 `.flow` 值表达式的类型。
   *
   * **复用 `typeOfAst`** —— 后者覆盖全部表达式形态（算术 / 拼接 / 索引 /
   * 切片 / attr / 调用 / 模板），而这里原先只处理 field + 字面量，
   * 于是 `y = x ++ [1]` 推不出类型（实测空数组的元素类型因此解不出来）。
   *
   * 与模板侧的区别只在「作用域」：这里没有局部变量、没有别名。
   */
  private exprType(e: Expr): FieldType | null {
    const helperRet = (name: string): FieldType | null => {
      const ht = helperTypeOf(name);
      if (!ht) return null;
      try {
        return fromJsonSchema(zod.toJSONSchema(ht.returns as never, { io: "output" }) as unknown);
      } catch {
        return null;
      }
    };
    return this.typeOfAst(
      e,
      (path) => resolveInTable(this.types, path),
      helperRet,
      {},
      new Map(),
    );
  }

  private verifyFail(s: FailStmt): void {
    for (const f of s.interpolates) {
      if (!resolveInTable(this.types, f)) {
        this.err(s.pos, `fail 消息引用了未知字段：${f}`);
      }
    }
  }

  /* ── 条件 ── */

  /**
   * 检查一间 `if` 的条件。
   *
   * `c` 是**任意** `Expr` —— 因为条件现在就是普通表达式。两件事：
   *
   *   ① 必须整体是 bool（`x + 1` 当条件要报错）
   *   ② 必须能落进 `Cond`（存储形态）—— 共用 `cond-encodable.ts`
   */
  private verifyCond(c: Expr): void {
    /*
     * 先判「能不能落进 `Cond`（存储形态）」。
     *
     * 这一步与 lower 共用同一份规则，所以下面各分支只需关心**类型**，
     * 不必再操心「函数调用」—— 那类错误在这里已经报过。
     *
     * 注意：**模板**条件不走这里。模板是立即求值的，`${if len(x) > 0}`
     * 合法（见 `checkTemplateCond`）。
     */
    for (const issue of unencodableIn(c)) {
      this.err(issue.pos, issue.message, issue.hint);
    }

    /* 整体必须是 bool —— 否则 `if x + 1` 会被当成「非空即真」放过去 */
    const t = this.exprType(c);
    if (t && t.kind !== "bool") {
      this.err(
        c.pos,
        `if 的条件必须是 bool，实际是 ${fieldKindName(t)}`,
        "判空写 `x isEmpty` 或 `len(xs) > 0`，不要直接写字段名。",
      );
    }

    switch (c.kind) {
      case "and":
      case "or":
        for (const x of c.items) this.verifyCond(x);
        return;
      case "not":
        this.verifyCond(c.inner);
        return;
      case "bool":
        return;
      case "compare":
        this.verifyCompare(c);
        return;
      case "elementOf":
        this.verifyElementOf(c);
        return;
      case "isEmpty":
        this.verifyIsEmpty(c);
        return;

      default:
        /*
         * 非布尔表达式当条件（`if x`、`if a + b`）。
         *
         * 不在这里重复报错 —— 上面 `exprType` 的 bool 判定已经报过了。
         * 但要继续检查它的内部（字段是否存在、调用是否合法），
         * 否则「未知字段」这类错会被吞掉。
         */
        this.verifyExpr(c);
        return;
    }
  }

  /**
   * `x isEmpty` —— 一元算子，只接受 array / str。
   *
   * 与 `OPS.isEmpty.fieldKinds` 保持一致：object 的字段编译期固定，
   * 不存在「空对象」这种运行期状态；数值/布尔没有「空」的概念。
   */
  private verifyIsEmpty(c: Extract<CondExpr, { kind: "isEmpty" }>): void {
    const t = this.operandType(c.left);
    /*
     * 左侧可以是任意表达式（含函数调用）—— `x isEmpty` 是**值**的运算，
     * 不是「字段专属」。`len(x) isEmpty` 没意义，但那是类型错（len
     * 返回 int），由下面的类型判定拦。
     */
    this.verifyExpr(c.left);
    if (!t) return; /* 推不出：不误报 */
    if (t.kind !== "array" && t.kind !== "str") {
      this.err(
        c.pos,
        `isEmpty 只接受 array / str：${fieldKindName(t)}`,
        "object 的字段在编译期固定，没有「空对象」；数值/布尔没有「空」的概念。",
      );
    }
  }

  /**
   * 操作数的类型。
   *
   * 现在操作数就是普通 `Expr`，所以直接复用完整的表达式类型推导 ——
   * 不再需要「字面量 / 字段 / 调用」三分支的手写判断。
   */
  private operandType(o: Expr): FieldType | null {
    return this.exprType(o);
  }

  private verifyCompare(c: Extract<CondExpr, { kind: "compare" }>): void {
    const lt = this.fieldTypeOf(c.left);
    const rt = this.fieldTypeOf(c.right);

    /*
     * 两侧都要**递归校验内部**。
     *
     * 早先只对 `field` 做 lookup，于是 `len(input.n) > 0` 里的
     * `len(...)` 调用**完全没被检查** —— 参数类型不合法也能通过。
     * 现在操作数是任意 `Expr`，必须走 `verifyExpr` 才能覆盖调用。
     */
    this.verifyExpr(c.left);
    this.verifyExpr(c.right);

    const ordering = c.op === "gt" || c.op === "gte" || c.op === "lt" || c.op === "lte";

    /* 有序比较：只允许数值 */
    if (ordering) {
      for (const [side, t] of [["左", lt], ["右", rt]] as const) {
        if (t && t.kind !== "int" && t.kind !== "float") {
          this.err(
            c.pos,
            `有序比较只能用于数值：${side}侧是 ${fieldKindName(t)}`,
            `字符串/枚举的字典序对 SMT 证明不可靠（z3 里它们是下标），引擎不支持。`,
          );
        }
      }
    }

    /* 相等比较：只允许标量 */
    if (!ordering) {
      for (const [side, t] of [["左", lt], ["右", rt]] as const) {
        if (t && !isScalar(t)) {
          this.err(
            c.pos,
            `相等比较只支持标量：${side}侧是 ${fieldKindName(t)}`,
            `数组/对象之间一律视为不相等（引擎不对复合值建模）。`,
          );
        }
      }
    }

    /* 可空字段参与比较必须写 `!`（与 null 字面量比较除外） */
    const rightIsNull = isLiteralExpr(c.right) && literalValueOf(c.right) === null;
    const leftIsNull = isLiteralExpr(c.left) && literalValueOf(c.left) === null;
    this.checkNullGuard(c.left, c.pos, c.op, rightIsNull);
    this.checkNullGuard(c.right, c.pos, c.op, leftIsNull);

    /*
     * 两侧类型必须兼容。
     *
     * 字面量可以**被推断**成字段的类型：
     *
     *     planning.type == "学情学需类"     str 字面量 → enum 字段  ✅
     *     score > 1                        int 字面量 → int 字段   ✅
     *     name == 1                        int 字面量 → str 字段   ❌
     *
     * 任一方向成立即可（谁宽谁窄不重要，字面量会被推断）。
     */
    if (lt && rt) {
      const compatible =
        sameShape(ignoreNullishField(lt), ignoreNullishField(rt)) ||
        literalFitsType(lt, rt) ||
        literalFitsType(rt, lt);
      if (!compatible) {
        this.err(
          c.pos,
          `比较两侧类型不一致`,
          `左 ${fieldKindName(lt)}，右 ${fieldKindName(rt)}。`,
        );
      }
    }
  }

  /**
   * 可空操作数必须写 `!`。
   *
   * `x == null` / `x != null` 例外 —— 那是**有意**比较 null。
   */
  private checkNullGuard(o: Expr, at: Pos, op: string, otherIsNull = false): void {
    if (o.kind !== "field") return;
    const t = resolveInTable(this.types, o.path);
    if (!t || t.nullish !== true) return;
    /*
     * 与 null 字面量比较是**有意**判断「有没有值」，不需要 `!`
     * （写了 `!` 反而恒假）。
     */
    if ((op === "eq" || op === "ne") && otherIsNull) return;
    if (o.nonNull) return;
    this.err(
      at,
      `可空字段参与比较但未排除 null：${o.path}`,
      `写 ${o.path}! 表示「非空时才满足」，等价于 ${o.path} != null and ...；` +
        `运行期若真的是 null，整个条件判 false。`,
    );
  }

  private fieldTypeOf(o: Expr): FieldType | null {
    return this.operandType(o);
  }

  /**
   * `x elementOf container`：x 是容器的一个元素。
   *
   * 容器必须是 array（且元素是标量）；x 的类型必须等于元素类型。
   */
  private verifyElementOf(c: Extract<CondExpr, { kind: "elementOf" }>): void {
    if (Array.isArray(c.right)) {
      /*
       * 字面量元组：左侧是元素，元组是集合。
       *
       * ## 字面量按**左侧类型**推断，不要求同形
       *
       * `planning.tools elementOf ("kb_search","case_strategy")`
       * 里，`planning.tools` 是 enum，字面量 `"kb_search"` 本身只能推出
       * str —— 但它应当被**推断为那个 enum 的取值**。
       *
       * 所以只要字面量的「底层形态」兼容（str 字面量配 enum 字段），
       * 就放行；真正的取值域检查在域校验里做（`literal-out-of-domain`）。
       */
      const lt = this.operandType(c.left);
      this.verifyExpr(c.left);
      for (const item of c.right) this.verifyExpr(item);

      if (lt) {
        for (const item of c.right) {
          const lit = this.inferLiteral(item);
          if (!lit) continue;
          if (!literalFitsType(lit, lt)) {
            this.err(
              c.pos,
              `elementOf 的两侧类型不一致`,
              `左侧是 ${fieldKindName(lt)}，元组里有 ${fieldKindName(lit)} 的字面量。`,
            );
            break;
          }
        }
      }
      this.checkNullGuard(c.left, c.pos, "elementOf");
      return;
    }

    /* 容器是字段（不是数组字面量时 TS 才知道是 FieldRef） */
    const container = c.right as FieldRef;
    const ct = this.lookup(container.path, container.pos);
    const lt = this.operandType(c.left);
    this.verifyExpr(c.left);

    if (ct) {
      if (ct.kind !== "array") {
        this.err(c.pos, `elementOf 的右侧必须是数组：${container.path} 是 ${fieldKindName(ct)}`);
      } else if (!isScalar(ct.items)) {
        this.err(
          c.pos,
          `elementOf 只支持标量元素：${container.path} 的元素是 ${fieldKindName(ct.items)}`,
          `数组/对象之间不判相等，嵌套集合的成员关系无法可靠判别。`,
        );
      } else if (lt && !literalFitsType(lt, ct.items) && !sameShape(ignoreNullishField(lt), ignoreNullishField(ct.items))) {
        this.err(
          c.pos,
          `elementOf 两侧类型不一致`,
          `左 ${fieldKindName(lt)}，容器元素 ${fieldKindName(ct.items)}。`,
        );
      }
    }
    this.checkNullGuard(c.left, c.pos, "elementOf");
  }

}

/**
 * 字面量类型能否**充当**目标类型。
 *
 * 与 `sameShape` 不同：这里允许「被推断」——
 *
 *   str 字面量 → enum 字段    ✅（`"a"` 就是那个 enum 的取值）
 *   int 字面量 → float 字段   ✅
 *   str 字面量 → int 字段     ❌
 *
 * 真正的取值域检查（`"foo"` 不在 enum 里）在编译期的域校验做。
 */
function literalFitsType(lit: FieldType, target: FieldType): boolean {
  switch (target.kind) {
    case "str":
      return lit.kind === "str";
    case "enum":
      return lit.kind === "str";
    case "int":
      return lit.kind === "int" || lit.kind === "float";
    case "float":
      return lit.kind === "int" || lit.kind === "float";
    case "bool":
      return lit.kind === "bool";
    default:
      return sameShape(ignoreNullishField(lit), ignoreNullishField(target));
  }
}

/** 判断表达式的 AST 节点是否是条件（`a > 0` 赋值给 bool 字段）。 */
function lastSeg(p: string): string {
  const parts = p.split(".");
  return parts[parts.length - 1] ?? p;
}

/** 对外入口。 */
export function checkFlow(
  file: FlowFile,
  contract?: FlowContract,
  inputKey?: string,
): CheckResult {
  return new Checker(contract, inputKey).check(file);
}

/**
 * 类型名 → FieldType。
 *
 * 模板检查器在局部变量里传的是**可读类型名**（`str` / `array<str>`），
 * 因为 `template-render` 不想依赖引擎的 FieldType。这里把它转回来。
 */
function nameToFieldType(name: string): FieldType | null {
  if (name === "str") return { kind: "str" };
  if (name === "int") return { kind: "int" };
  if (name === "float") return { kind: "float" };
  if (name === "bool") return { kind: "bool" };
  if (name.startsWith("array<") && name.endsWith(">")) {
    const inner = nameToFieldType(name.slice(6, -1));
    return inner ? { kind: "array", items: inner } : null;
  }
  if (name.startsWith("enum")) return { kind: "enum", values: [] };
  return null;
}

/**
 * 把 `CondIssue` 转成模板检查能用的文案。
 *
 * 提示语与 `compile.ts` 的 `describeCompileError` 对齐 —— 同一个问题在
 * `if` 语句和模板里应当给出同样的解释。
 */
function describeCondIssue(i: CondIssue): { message: string; hint?: string } {
  switch (i.kind) {
    case "null-unguarded":
      return {
        message: `可空字段参与 ${i.op} 前必须排除 null：${i.field}`,
        hint: `写成 ${i.field}! 表示「非空才比较」——运行期若为 null，这个分支直接不成立。`,
      };
    case "useless-null-compare":
      return {
        message: `字段 ${i.field} 不是可空类型，和 null 比较恒为假`,
        hint: "删掉这个条件，或确认字段类型是否该声明为可空。",
      };
    case "operator-wrong-type":
      return {
        message: `算子 ${i.op} 不适用于 ${i.field}（实际 ${i.actual}，只接受 ${i.allowed.join(" / ")}）`,
      };
    case "literal-out-of-domain":
      return {
        message: `字面量 ${i.literal} 不在 ${i.field} 的取值范围内（只允许 ${i.allowed.join(" / ")}）`,
      };
  }
}
