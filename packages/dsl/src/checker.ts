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
import { checkTemplateBody } from "./template-check.js";
import { checkCondExpr } from "./cond-semantics.js";
import { ownerOf, ownerLabel } from "@silvermelon233/cflows-schema";
import { typeOfAst, nameToFieldType } from "./expr-type.js";
import { parseExprCode } from "./parser.js";
import { templateHelperCalls } from "./template-refs.js";
import { z as zod } from "zod";
import { typeAtPath, resolveInTable, sameShape, fieldKindName, ignoreNullishField } from "@silvermelon233/cflows-schema";
import { TypeEnv, getBuiltinFn, isBuiltinFn, isDynamicRet } from "@silvermelon233/cflows-schema";
import { toField } from "@silvermelon233/cflows-engine";
import { checkCond, type CondIssue } from "@silvermelon233/cflows-schema";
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
  Pos,
  Stmt,
  TypeExpr,
  PromptFnStmt,
} from "./ast.js";

/** 一条类型错误（带源码位置）。 */
export interface CheckError {
  readonly line: number;
  readonly column: number;
  readonly message: string;
  /** 修复建议（可选）。 */
  readonly hint?: string;
  /** 本地化错误码（可选；有则前端可按语言翻译，无则回退 message）。 */
  readonly code?: import("./i18n.js").ErrorCode;
  readonly params?: Readonly<Record<string, string | number>>;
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
   * 改造前三套表并存（checker 的 types / 引擎侧独立推导 / compile 的
   * producers），三者互不校验。现在统一到 TypeEnv：写入口只有 `declare()`，
   * 冲突检测、可空性合并、不动点迭代都在那一处。
   */
  private readonly env = new TypeEnv();
  /** 兼容旧代码的视图：`types.get(x)` 仍然可用。 */
  private get types(): ReadonlyMap<string, FieldType> {
    return this.env.all();
  }
  /**
   * 宏表：来自同名 `.prompt-macros` 文件（**不在 `.flow` 里定义**）。
   *
   * 纯文本替换，不产生类型 —— 但模板检查要认识这些名字，
   * 否则调用宏会被报成「未知函数或 helper」。
   */
  private readonly macros: Map<string, { name: string; params: readonly string[]; body: string }>;
  /**
   * prompt 函数表（`.flow` 里的 `promptfn` 定义）—— 带类型。
   *
   * 每个函数的**参数类型**与**返回类型**都绑定已有字段（`input.facts`），
   * 编译期据此校验调用方实参、检查函数体、推出调用返回类型。
   */
  private readonly promptFns = new Map<
    string,
    {
      readonly name: string;
      readonly params: readonly { readonly name: string; readonly type: FieldType }[];
      readonly ret: FieldType;
      readonly stmt: PromptFnStmt;
    }
  >();
  private readonly producedBy = new Map<string, Pos>();
  private readonly errors: CheckError[] = [];
  /**
   * 待检查的模板（第二遍统一处理）。
   *
   * 模板检查需要完整的字段类型表，所以不能在遍历时立即查 —— 那时
   * 类型表还在填。见 `verifyTemplate` 与 `check()` 的注释。
   */
  private readonly pendingTemplates: {
    body: string;
    pos: Pos;
    aliases: ReadonlyMap<string, FieldType>;
  }[] = [];

  /** 场景的「整个请求体」挂到哪个 world 字段（如 `input.history`）。 */
  private readonly inputKey: string;

  /** prompt 函数定义（来自独立 `.promptfn` 文件，顺序无关）。 */
  private readonly promptFnDefs: readonly PromptFnStmt[];

  constructor(
    private readonly contract?: FlowContract,
    inputKey?: string,
    macros?: readonly { readonly name: string; readonly params: readonly string[]; readonly body: string }[],
    promptFnDefs?: readonly PromptFnStmt[],
  ) {
    this.inputKey = inputKey ?? "input";
    this.macros = new Map((macros ?? []).map((m) => [m.name, { ...m, params: [...m.params] }]));
    this.promptFnDefs = promptFnDefs ?? [];
  }

  private err(
    at: Pos,
    message: string,
    hint?: string,
    code?: import("./i18n.js").ErrorCode,
    params?: Readonly<Record<string, string | number>>,
  ): void {
    this.errors.push({
      line: at.line,
      column: at.column,
      message,
      ...(hint ? { hint } : {}),
      ...(code ? { code } : {}),
      ...(params ? { params } : {}),
    });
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
     * **全局名空间检查** —— 字段名不能与内建函数 / helper / 模板关键字重名。
     *
     * 为什么要有：`len = 1` 这类声明会让 `len(x)` 的语义含糊（是字段还是
     * 内建函数？），而模板里 `${len}` 与 `${len(x)}` 只差一对括号，
     * 一旦同名，排查成本极高。
     *
     * 只查**根段**：`planning.type` 的根是 `planning`，那才是名字；
     * 子路径（`.type`）是结构，不需要独占名空间。
     */
    const root = field.split(".")[0]!;
    const owner = ownerOf(root);
    if (owner !== undefined && owner !== "variable") {
      this.err(
        at,
        `名字 "${root}" 已被「${ownerLabel(owner)}」占用，不能用作字段/变量`,
        `换一个名字。内建函数、模板关键字、注册的 function/helper 都占有名字。`,
        "name-taken",
        { name: root },
      );
      return;
    }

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
        "field-type-conflict",
        { field, prev: fieldKindName(conflict.previous), next: fieldKindName(conflict.incoming) },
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
        "unknown-field",
        { field },
      );
      return null;
    }
    return t;
  }

  /* ── prompt 函数 ── */

  /**
   * 解析「字段绑定」→ 类型。`p` 形如 `input.facts` 或 `input.facts[]`
   * （`[]` 后缀表示取数组元素类型）。
   */
  private resolveBind(bind: string, at: Pos): FieldType | null {
    const wantElem = bind.endsWith("[]");
    const path = wantElem ? bind.slice(0, -2) : bind;
    const base = resolveInTable(this.types, path);
    if (!base) {
      this.err(
        at,
        `promptfn 的类型绑定指向未知字段：${bind}`,
        `类型只能绑定已有字段（如 input.facts / input.facts[0]）。`,
      );
      return null;
    }
    if (!wantElem) return base;
    if (base.kind !== "array") {
      this.err(at, `promptfn 的 [0] 只能用于数组字段：${bind}`, `该字段不是数组。`);
      return null;
    }
    return base.items;
  }

  /** 收集一个 promptfn：解析参数/返回类型，登记名字（供调用解析）。 */
  private collectPromptFn(s: PromptFnStmt): void {
    if (this.promptFns.has(s.name)) {
      this.err(s.pos, `promptfn ${s.name} 重复定义`);
      return;
    }
    /* 名字不能与内建/helper/字段冲突 */
    const owner = ownerOf(s.name);
    if (owner !== undefined && owner !== "variable") {
      this.err(s.pos, `名字 "${s.name}" 已被占用，不能用作 promptfn 名`);
      return;
    }

    const params: { name: string; type: FieldType }[] = [];
    for (const p of s.params) {
      const t = this.resolveBind(p.bind, p.pos);
      if (!t) return;
      params.push({ name: p.name, type: t });
    }

    let ret: FieldType;
    if (s.returnBind) {
      const t = this.resolveBind(s.returnBind, s.returnPos ?? s.pos);
      if (!t) return;
      ret = t;
    } else {
      /* 不写返回 = str；只有模板体合法（表达式体若不写，要求结果是 str） */
      ret = { kind: "str" };
    }

    this.promptFns.set(s.name, { name: s.name, params, ret, stmt: s });
  }

  /**
   * 检查 promptfn 的调用依赖**无环**（禁止递归）。
   *
   * 递归/互相调用会让运行期无限展开，直接编译期拒绝。
   * 提取每个函数体里调用的 promptfn 名字，建图，DFS 找环。
   */
  private checkPromptFnCycles(): void {
    const names = this.promptFnDefs.map((d) => d.name);
    const nameSet = new Set(names);
    /* 名字 → 它直接调用的 promptfn 集合 */
    const edges = new Map<string, Set<string>>();
    for (const def of this.promptFnDefs) {
      const calls = new Set<string>();
      if (def.body.kind === "template") {
        for (const c of templateHelperCalls(def.body.body)) {
          if (nameSet.has(c.helper)) calls.add(c.helper);
        }
      } else {
        this.collectCallNames(def.body.value, calls, nameSet);
      }
      edges.set(def.name, calls);
    }

    /* DFS 三色标记找环 */
    const WHITE = 0, GRAY = 1, BLACK = 2;
    const color = new Map<string, number>();
    for (const n of names) color.set(n, WHITE);
    const stack: string[] = [];
    const reported = new Set<string>();

    const dfs = (n: string): void => {
      color.set(n, GRAY);
      stack.push(n);
      for (const m of edges.get(n) ?? []) {
        const c = color.get(m) ?? WHITE;
        if (c === GRAY) {
          /* 找到环：stack 从 m 开始到 n */
          const idx = stack.indexOf(m);
          const cycle = [...stack.slice(idx), m];
          const key = [...cycle].sort().join(",");
          if (!reported.has(key)) {
            reported.add(key);
            const def = this.promptFnDefs.find((d) => d.name === m);
            this.err(
              def?.pos ?? { line: 1, column: 1 },
              `promptfn 存在递归/循环依赖：${cycle.join(" → ")}`,
              `prompt 函数必须无环（禁止递归）。把公共片段抽成不互相引用的函数。`,
            );
          }
        } else if (c === WHITE) {
          dfs(m);
        }
      }
      stack.pop();
      color.set(n, BLACK);
    };
    for (const n of names) if ((color.get(n) ?? WHITE) === WHITE) dfs(n);
  }

  /** 从表达式 AST 里收集引用的 promptfn 名（递归所有子表达式）。 */
  private collectCallNames(
    e: Expr | CondExpr,
    out: Set<string>,
    nameSet: ReadonlySet<string>,
  ): void {
    const visit = (x: unknown): void => {
      if (!x || typeof x !== "object") return;
      const node = x as { kind?: string; fn?: string; args?: { value: unknown }[] };
      if (node.kind === "call" && typeof node.fn === "string" && nameSet.has(node.fn)) {
        out.add(node.fn);
      }
      for (const key of Object.keys(node)) {
        const v = (node as Record<string, unknown>)[key];
        if (Array.isArray(v)) v.forEach(visit);
        else if (v && typeof v === "object") visit(v);
      }
    };
    visit(e);
  }

  /**
   * 检查 promptfn 的函数体（模板体 / 表达式体），在独立作用域里绑定形参。
   */
  private verifyPromptFn(s: PromptFnStmt): void {
    const fn = this.promptFns.get(s.name);
    if (!fn) return; /* 收集阶段已报错 */
    const paramEnv = new Map<string, FieldType>(fn.params.map((p) => [p.name, p.type]));

    if (s.body.kind === "template") {
      if (s.returnBind && fn.ret.kind !== "str") {
        this.err(s.returnPos ?? s.pos,
          `promptfn ${s.name} 的模板体返回 str，但声明了 ${fieldKindName(fn.ret)} 的返回绑定`,
          `模板体只能返回 str；要返回别的类型请用表达式体。`);
      }
      /* 用独立作用域检查模板：形参当局部变量（类型已定） */
      const issues = checkTemplateBody(
        s.body.body,
        {
          fieldType: (path) => {
            const root = path.split(".")[0]!;
            const pt = paramEnv.get(root);
            if (pt) return typeAtPath(pt, path.split(".").slice(1).join("."));
            return resolveInTable(this.env.all(), path);
          },
          macros: this.macros as never,
          promptFns: this.promptFnView(),
        },
        s.body.pos,
      );
      for (const i of issues) this.err({ line: i.line, column: i.column }, i.message, i.hint);
      return;
    }

    /* 表达式体：类型必须与返回类型一致 */
    const t = this.exprTypeInEnv(s.body.value, paramEnv);
    if (t && !sameShape(ignoreNullishField(t), ignoreNullishField(fn.ret))) {
      this.err(s.body.pos,
        `promptfn ${s.name} 的表达式体类型 ${fieldKindName(t)} 与返回类型 ${fieldKindName(fn.ret)} 不符`);
    }
  }

  /**
   * 在「形参作用域」里求一个表达式的类型。
   *
   * 形参名优先于全局字段。其余走全局类型表。
   */
  private exprTypeInEnv(
    e: Expr | CondExpr,
    locals: ReadonlyMap<string, FieldType>,
  ): FieldType | null {
    const typeOfField = (path: string): FieldType | null => {
      const root = path.split(".")[0]!;
      const lt = locals.get(root);
      if (lt) return typeAtPath(lt, path.split(".").slice(1).join("."));
      return resolveInTable(this.types, path);
    };
    const helperRet = (name: string): FieldType | null => {
      /* promptfn 自身也能被调用：返回类型已知 */
      const pf = this.promptFns.get(name);
      if (pf) return pf.ret;
      return helperTypeOf(name)
        .map((ht) => {
          try {
            return fromJsonSchema(zod.toJSONSchema(ht.returns as never, { io: "output" }) as unknown);
          } catch {
            return null;
          }
        })
        .unwrapOr(null);
    };
    return typeOfAst(e, typeOfField, helperRet, {}, new Map());
  }

  /* ── 语句 ── */

  /**
   * **只检查 prompt 函数**（不涉及 flow 语句）—— 单独编译入口。
   *
   * 用于编辑器/CLI 单独校验 `<flow名>.promptfn`：给定契约（提供 input 字段类型），
   * 收集 + 环检测 + 检查每个函数体，只报 promptfn 自身的错误。
   */
  checkPromptFnsOnly(): CheckResult {
    if (this.contract) {
      this.env.seed("input", this.contract.input);
      this.producedBy.set("input", { line: 0, column: 0 });
      this.env.seed("output", { kind: "object", fields: { ...this.contract.output } });
      this.producedBy.set("output", { line: 0, column: 0 });
    }
    for (const s of this.promptFnDefs) this.collectPromptFn(s);
    this.checkPromptFnCycles();
    for (const s of this.promptFnDefs) this.verifyPromptFn(s);
    return { types: this.env.all(), producedBy: this.producedBy, errors: this.errors };
  }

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

      /*
       * `output` 与 `input` **同样整棵树 seed**。
       *
       * 早先这里按字段拆开（`output.blocked` / `output.text` …），后果是
       * 「`output` 这个整体」在类型表里根本不存在 —— 于是整块赋值
       *
       *     output = { blocked: false, text: [] }
       *
       * 里的 `{...}` 查不到期望类型，`[]` 退化成自由变量，收敛后报
       * 「字段 text 的类型无法确定」。而 `output` 的类型本来是**契约
       * 明确给定**的，完全不该推不出来。
       *
       * 拆散也没有好处：`resolveInTable` 本来就支持「先找根键、再沿
       * 路径下钻」，`output.text` 照样查得到（`output` → 下钻 `text`）。
       */
      this.env.seed("output", { kind: "object", fields: { ...this.contract.output } });
      this.producedBy.set("output", { line: 0, column: 0 });
    }

    /*
     * 第 0.5 步：**收集 prompt 函数**并解析其参数/返回类型。
     *
     * 类型都绑定已有字段（`input.facts`、`input.facts[0]`），
     * 用 `input`/`output` 已 seed 的契约 tree 解析即可（此时还没跑 fixpoint，
     * 但 promptfn 只能绑定 input/output 这类根字段，不依赖用户变量）。
     */
    for (const s of this.promptFnDefs) this.collectPromptFn(s);
    /* promptfn 依赖必须无环（递归禁止）—— 编译期直接拒 */
    this.checkPromptFnCycles();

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
     * **收敛后：所有类型必须唯一确定。**
     *
     * `x = []` 会登记成 `array<?1>`（元素类型待定），好让后续的
     * `x ++ [1]` 能把 `?1` 解成 int。但如果迭代收敛了 `?1` 仍是自由变量，
     * 说明这个字段的类型**根本没人约束** —— 那是真实的错误，必须报。
     *
     * 早先这一步只写在 `TypeEnv` 的注释里（「由调用方报」），从没实现，
     * 于是 `x = [];` 单独出现会静默通过，类型是 `array<?1>`。
     */
    if (iter.converged) {
      for (const u of this.env.unresolvedFields()) {
        this.err(
          { line: 1, column: 1 },
          `字段 ${u.field} 的类型无法确定：${u.where}未定`,
          `从来没有别的语句约束它。给它一个具体的值，或让另一分支/后续语句定类型；\n` +
            `空数组/空对象必须能从上下文推出元素类型：\n` +
            `    x = [];          ← 元素类型无人指定\n` +
            `    x = [1, 2, 3];   ← 这样就确定了`,
        );
      }
    }

    /*
     * 第 2 步：检查所有**读取**。
     *
     * 此时类型表已稳定，读取检查不会因顺序而误报。
     */
    for (const s of this.promptFnDefs) this.verifyPromptFn(s);
    for (const s of file.stmts) this.verifyStmt(s);

    /*
     * 第 3 步：**模板检查**。
     *
     * 到这里字段类型表已经完全稳定 —— 这正是模板检查需要的输入：
     * 它要回答「`input.a.b` 是什么类型」「`${len(x)}` 里 x 是不是数组」。
     *
     * 模板检查是**独立单元**（`checkTemplateBody`），不依赖 Checker 类，
     * 只依赖「字段路径 → 类型」这张表。所以它也能脱离 flow 单独跑
     * （编辑器改一个 prompt 正文时，不需要重建整图）。
     *
     * 走到这一步还没报错，说明 flow 本身类型正确；模板检查通过后，
     * 整个 flow 的检查就完成了。
     */
    this.checkAllTemplates();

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
      case "assign":
        this.collectAssign(s);
        return;
      case "if":
        this.collectStmt(s.body);
        return;
      case "fail":
        /* fail 不产出字段 */
        return;
    }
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
        const want = this.expectedTypeOf(t.path) ?? resolveInTable(this.types, t.path);
        const items = own
          ?? (want?.kind === "array" ? want.items : null)
          ?? this.env.varAt(`arr:${at}`, "array 的元素类型");
        this.declare(t.path, { kind: "array", items: items as FieldType }, t.pos);
      }
      return;
    }
    if (v.kind === "object") {
      /*
       * object 字面量：与数组同理 —— **元素类型优先从目标字段的已有类型取**
       * （期望类型），取不到才新建类型变量。
       *
       * 不做传播时 `output = { blocked: false, text: [] }` 里那个 `[]`
       * 会变成一个自由变量，收敛后仍解不出元素类型 → 报「text未定」。
       * 而 `output` 的契约类型是明确的（`text: array<str>`），本来就能
       * 直接定下来。
       */
      const at = `${v.pos.line}:${v.pos.column}`;
      for (const t of s.targets) {
        const wantFields = this.expectedFieldsOf(t.path);

        const fields: Record<string, FieldType> = {};
        for (const f of v.fields) {
          const own = this.inferLiteral(f.value);
          /* 本次字面量推不出 → 用目标的同名字段类型 → 再退到类型变量 */
          const expected = wantFields?.[f.key] ?? null;
          fields[f.key] = (own ??
            expected ??
            this.env.varAt(`obj:${at}:${f.key}`, `object 字段 ${f.key}`)) as FieldType;
        }
        this.declare(t.path, { kind: "object", fields }, t.pos);
      }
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
   * 取一个字段路径的**期望类型**（来自契约 seed）。
   *
   * ## 为什么不能只用 `resolveInTable`
   *
   * 契约是**按响应键分别 seed** 的：
   *
   *     seed("output.blocked", bool)
   *     seed("output.text", array<str>)
   *
   * 所以 `this.types` 里根本没有 `output` 这一个键 ——
   * `output = { blocked: false, text: [] }` 查 `output` 会落空，
   * 里面那个 `[]` 就退化成自由变量，收敛后报「text未定」。
   *
   * 这里把「前缀相同的键」拼回一棵树，于是 `output` → `{blocked, text}`。
   * 整块赋值（`output = {...}`）才有期望类型可用。
   */
  private expectedTypeOf(path: string): FieldType | null {
    const direct = resolveInTable(this.types, path);
    if (direct) return direct;

    const prefix = `${path}.`;
    const fields: Record<string, FieldType> = {};
    for (const [k, v] of this.types) {
      if (!k.startsWith(prefix)) continue;
      const rest = k.slice(prefix.length);
      if (rest.includes(".")) continue; /* 只取直接子键 */
      fields[rest] = v;
    }
    return Object.keys(fields).length > 0 ? { kind: "object", fields } : null;
  }

  /** 同上，但只取 object 的字段表。 */
  private expectedFieldsOf(path: string): Record<string, FieldType> | null {
    const t = this.expectedTypeOf(path);
    return t?.kind === "object" ? t.fields : null;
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
     * **prompt 函数调用** —— 返回类型已知（绑定的字段类型）。
     * 优先于 builtin/注册函数判断。
     */
    const pf = this.promptFns.get(v.fn);
    if (pf) {
      for (const t of s.targets) this.declare(t.path, pf.ret, t.pos);
      return;
    }
    /*
     * **内建函数**（`len` / `subsetOf`）—— 与 `<>`/`++` 同层。
     *
     * 它们不在函数注册表里（那是宿主的业务函数），也不需要注册。
     * 返回类型静态可知 → 直接 declare。
     */
    const builtin = getBuiltinFn(v.fn);
    if (builtin) {
      /*
       * 内建的返回类型可能是函数（`last(xs)` → 元素类型）。
       * 用实参类型现推；推不出就**不登记**（留待后续轮次再推）。
       */
      const retDecl = builtin.ret;
      const ret = isDynamicRet(retDecl)
        ? retDecl(
            [...v.args]
              .sort((a, b) => Number(a.name) - Number(b.name))
              .map((a) => this.exprType(a.value))
              .filter((t): t is FieldType => t !== null),
          )
        : retDecl;
      if (ret) for (const t of s.targets) this.declare(t.path, ret, t.pos);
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

    /*
     * `getFunction` 返回 Result。这里「未注册」是一条**编译诊断**，
     * 所以用 `unwrapOr` + 早期返回，比 `match` 更容易读
     * （match 的两个分支里一个要调 this.err，副作用让链式变难读）。
     */
    const spec = getFunction(v.fn).unwrapOr(null);
    if (!spec) {
      this.err(
        v.pos,
        `未注册的函数：${v.fn}`,
        `可用函数见 GET /api/v1/code/functions`,
        "unknown-function",
        { fn: v.fn },
      );
      return;
    }

    const outKeys = Object.keys(spec.outputs);

    /*
     * **函数调用上不许取字段。**
     *
     * `a = f(x).b` 把「调用」和「取字段」压进一条语句，读的人看不出
     * 这里有两个语义动作；多层 `f(x).a.b` 更要在类型、lower、求值
     * 三处下钻。统一形态是两步：
     *
     *     a = f(x);
     *     b = a.b;
     *
     * 模板里的 helper 投影（`${basic(p).city}`）不走这里 —— 它不是
     * 函数，也不产生节点。
     */
    if (v.project !== undefined) {
      this.err(
        v.pos,
        `函数调用后面不能直接取字段：${v.fn}(...).${v.project}`,
        `先赋值再取字段：\n  r = ${v.fn}(...);\n  a = r.${v.project};`,
      );
      return;
    }

    /*
     * **单输出**：`a = f(x)` —— 唯一的返回值直接绑定到左侧字段。
     *
     * 不再要求左侧名字等于输出键。函数只有一个返回值时，「返回值就是
     * 这个值」是唯一合理的读法；强制 `messages = text.splitMessages(...)`
     * 必须同名，会让调用方为了名字去迁就 API。
     */
    if (outKeys.length === 1) {
      if (s.targets.length > 1) {
        this.err(
          s.pos,
          `输出个数不符：${v.fn} 只有 1 个输出（${outKeys[0]}），这里接了 ${s.targets.length} 个`,
          `一条赋值只产出一个值。分档/汇总这类结果请让函数返回一个对象，` +
            `再按字段逐个取：a = f(...); b = a.字段;`,
        );
        return;
      }
      const t = toField(spec.outputs[outKeys[0]!] as never);
      if (t) for (const x of s.targets) this.declare(x.path, t, x.pos);
      return;
    }

    /*
     * **多输出函数用单个变量接收 = 接住整个输出对象。**
     *
     *   r = course.bundle(history=input);   ← r: { course, courses }
     *   course = r.course;                  ← 再按字段取
     *
     * 早先要求「必须按名字解包」（`course, courses = f(...)`），但那是
     * 唯一一处让「一条语句产出一个值」出现例外的地方 —— 图上没法画、
     * 编辑器没法单独改某个目标。现在左侧**只允许单个目标**，多输出
     * 一律先接整个对象、再取字段。
     */
    if (s.targets.length === 1) {
      const fields: Record<string, FieldType> = {};
      for (const key of outKeys) {
        const t = toField(spec.outputs[key]! as never);
        if (t) fields[key] = t;
      }
      for (const t of s.targets) {
        this.declare(t.path, { kind: "object", fields }, t.pos);
      }
      return;
    }

    /* 兜底：解析器已保证只有一个目标，走到这里说明 AST 被手搓过 */
    if (s.targets.length > 1) {
      this.err(
        s.pos,
        `赋值左侧只能是单个目标：${v.fn} 有 ${outKeys.length} 个输出（${outKeys.join(", ")}）`,
        `先接住整个对象再取字段：\n  r = ${v.fn}(...);\n  a = r.${outKeys[0]};`,
      );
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

  /**
   * **一条语句最多一个「外部操作」**。
   *
   * ## 什么叫外部操作
   *
   * 会产生**独立节点**、有外部副作用（调模型 / 调外部服务 / 渲染大纲）
   * 的那几种：
   *
   *   `llm.text(...)` / `llm.object(...)`   花钱的模型调用
   *   `prompt \`...\``                       一个 prompt 节点
   *   注册函数 `kb.search(...)` 等            一行节点，一次外部 IO
   *
   * 内建函数（`len` / `trim` / `join` …）与 helper **不算** —— 它们是纯
   * 值变换，不产生节点、不做 IO，嵌多少层都无所谓。
   *
   * ## 为什么必须限制
   *
   * 一个节点只能表达**一次**操作。`a = f(g(x))` 里 `f` 和 `g` 各是一个
   * 节点，但赋值语句只有一个目标 —— lower 只能挑一个，另一个静默消失。
   *
   * 这不是理论问题：`output.reply = llm.text(user=llm.text(user=...))`
   * 曾经能编译通过，**内层 llm 被整个丢掉**，运行期少调一次模型却看不
   * 出任何异常。
   *
   * 所以在这里**明确禁止**，让每个外部操作都写成独立语句、各自占一个节点：
   *
   * ```text
   * t1 = kb.search(query=q);         ← 节点 1
   * output.reply = llm.text(user=t1); ← 节点 2
   * ```
   */
  private verifyOneWorker(s: Stmt): void {
    const value =
      s.kind === "assign" ? s.value : s.kind === "if" ? null : null;
    if (!value) return;
    /* 布尔表达式不是 worker，里面也不可能藏 llm（条件不允许调用） */
    if (isBoolExpr(value)) return;

    const workers = collectWorkers(value);
    if (workers.length <= 1) return;

    const first = workers[0]!;
    const extra = workers[1]!;
    this.err(
      extra.pos,
      `一条语句只能有一个「外部操作」，这里出现了 ${workers.length} 个：${workers.map((w) => w.name).join("、")}`,
      `\`${first.name}\` 与 \`${extra.name}\` 各需要一个节点，但一条赋值语句只能产出一个节点。\n` +
        `拆成两条语句，用中间字段串起来：\n` +
        `    t = ${first.name}(...);\n` +
        `    output.x = ${extra.name}(... = t);`,
    );
  }

  private verifyStmt(s: Stmt): void {
    switch (s.kind) {
      case "assign":
        this.verifyOneWorker(s);
        this.verifyAssign(s);
        return;
      case "if":
        this.verifyCond(s.cond);
        /*
         * 体也要查「一个外部操作」—— `if c: a = f(g(x))` 一样会丢节点。
         * （verifyStmt 递归下去会再调一次，这里不重复查。）
         */
        this.verifyStmt(s.body);
        return;
      case "fail":
        this.verifyFail(s);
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
  /**
   * 登记一个模板，**留到第二遍统一检查**。
   *
   * ## 为什么不在遍历时直接查
   *
   * 模板检查需要**完整的字段类型表** —— 它要回答「`input.a.b` 是什么类型」
   * 「`${len(x)}` 里 x 是不是数组」。而遍历过程中类型表还在填，同一份模板
   * 早查晚查结论可能不同。
   *
   * 所以这里只登记（含 `.format` 别名），等第 2 步类型表稳定后，
   * `check()` 统一跑一遍 `checkTemplateBody`。
   */
  private verifyTemplate(v: Extract<Expr, { kind: "template" }>): void {
    /* 别名先登记：它们本身是表达式，要正常校验 */
    const aliases = new Map<string, FieldType>();
    for (const f of v.format) {
      this.verifyExpr(f.value);
      const t = this.exprType(f.value);
      if (t) aliases.set(f.name, t);
    }
    this.pendingTemplates.push({ body: v.body, pos: v.pos, aliases });
  }

  /**
   * 第二遍：统一检查所有模板。
   *
   * ## 输入是「编译后的字段类型表」
   *
   * 每个模板只拿它需要的那部分能力：
   *
   *   字段路径 → 类型      直接用 `this.env`（已收敛）
   *   helper 返回值        查 helper 注册表
   *   宏表                 本次 flow 的 `helper` 定义
   *
   * ## 与 flow 编译的关系
   *
   * **互不影响**：模板检查不改类型表、不产生节点；它只读。
   * 所以「模板有错」不会污染 flow 的编译结果 —— 反之亦然。
   * 但**只要有一边报错，整体就不通过**，由 `check()` 汇总。
   */
  private checkAllTemplates(): void {
    for (const t of this.pendingTemplates) {
      const issues = checkTemplateBody(
        t.body,
        {
          fieldType: (path) => resolveInTable(this.env.all(), path),
          aliases: t.aliases,
          macros: this.macros as never,
          promptFns: this.promptFnView(),
        },
        t.pos,
      );
      for (const i of issues) {
        this.err({ line: i.line, column: i.column }, i.message, i.hint);
      }
    }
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

    const helperRet = (name: string): FieldType | null =>
      helperTypeOf(name)
        .map((ht) => {
          try {
            return fromJsonSchema(
              zod.toJSONSchema(ht.returns as never, { io: "output" }) as unknown,
            );
          } catch {
            return null;
          }
        })
        .unwrapOr(null);

    return typeOfAst(parsed.expr, typeOfField, helperRet, env, aliases);
  }


  /** promptFns → 模板检查用的视图（名字 → 参数类型数组 + 返回类型）。 */
  private promptFnView(): ReadonlyMap<
    string,
    { readonly params: readonly FieldType[]; readonly ret: FieldType }
  > {
    const m = new Map<string, { params: FieldType[]; ret: FieldType }>();
    for (const [name, fn] of this.promptFns) {
      m.set(name, { params: fn.params.map((p) => p.type), ret: fn.ret });
    }
    return m;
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
    /*
     * **prompt 函数调用**：校验位置参数个数与类型。
     */
    const pf = this.promptFns.get(v.fn);
    if (pf) {
      const args = [...v.args].sort((a, b) => Number(a.name) - Number(b.name));
      if (args.length !== pf.params.length) {
        this.err(v.pos, `promptfn ${v.fn} 需要 ${pf.params.length} 个参数，传了 ${args.length} 个`);
        return;
      }
      args.forEach((a, i) => {
        this.verifyExpr(a.value);
        const got = this.exprType(a.value);
        const want = pf.params[i]!;
        if (got && !sameShape(ignoreNullishField(got), ignoreNullishField(want.type))) {
          this.err(a.value.pos,
            `promptfn ${v.fn} 的第 ${i + 1} 个参数（${want.name}）类型不符`,
            `要 ${fieldKindName(want.type)}，实际是 ${fieldKindName(got)}。`);
        }
      });
      return;
    }

    /*
     * `llm.*` —— **实参必须是字段引用**。
     *
     * ## 为什么
     *
     * lower 里 llm 节点的 `from` 是从实参**取字段名**（`argField`）：
     *
     *     from: { user_prompt: argField(v, "user") }
     *
     * 实参不是字段时它返回 `""`，于是 `user_prompt: ""` —— **静默变成
     * 空 prompt**，而不是报错。早先 `llm.text(user=llm.text(...))` 能通过
     * 编译，内层整个消失。
     *
     * 所以这里强制：值类实参只能是字段引用。要传计算结果，先赋给字段：
     *
     *     t = trim(input.text);
     *     output.reply = llm.text(profile="main", user=t);
     *
     * ## 例外
     *
     *   `returns=`   类型表达式，不是值
     *   `profile=` / `model=` 等  字符串字面量，由 llmSlots 读取
     */
    if (v.fn.startsWith("llm.")) {
      for (const a of v.args) {
        if (a.name === "returns") continue; /* 类型表达式，不是值 */
        if (LLM_SLOT_ARGS.has(a.name)) {
          this.verifyExpr(a.value);
          continue;
        }
        if (a.value.kind !== "field") {
          this.err(
            a.value.pos,
            `${v.fn} 的参数 ${a.name} 必须是字段引用，不能是${describeExpr(a.value)}`,
            `llm 调用只接受字段作为输入 —— 它的节点必须能说清「从哪个字段读」。\n` +
              `先把结果赋给一个字段：\n` +
              `    t = ${a.name === "user" ? "trim(input.text)" : "..."};\n` +
              `    output.x = ${v.fn}(profile=..., ${a.name}=t);`,
          );
        }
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

    /*
     * 先找函数，找不到再找 helper（helper 不产生节点，只做值变换）。
     *
     * `getFunction` 与 `helperTypeOf` 都返回 Result —— 用 `orElse` 把
     * 「函数没有，试试 helper」表达成一条链，而不是三层 if 嵌套。
     */
    const found = getFunction(v.fn)
      .map((spec) => ({ kind: "function" as const, spec }))
      .orElse(() => helperTypeOf(v.fn).map((ht) => ({ kind: "helper" as const, ht })));
    if (found.isErr()) {
      this.err(v.pos, `未知函数或 helper：${v.fn}`);
      return;
    }
    if (found.value.kind === "helper") {
      this.verifyHelperArgs(v);
      return;
    }
    const spec = found.value.spec;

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
      const pf = this.promptFns.get(name);
      if (pf) return pf.ret;
      return helperTypeOf(name)
        .map((ht) => {
          try {
            return fromJsonSchema(
              zod.toJSONSchema(ht.returns as never, { io: "output" }) as unknown,
            );
          } catch {
            return null;
          }
        })
        .unwrapOr(null);
    };
    return typeOfAst(
      e,
      (path) => resolveInTable(this.types, path),
      helperRet,
      {},
      new Map(),
      (pos, message, hint) => this.err(pos, message, hint),
      (a, b) => {
        const r = this.env.unifyTypes(a, b);
        return r.ok ? { ok: true, type: r.type as FieldType } : { ok: false, reason: r.error.reason };
      },
      /*
       * 空数组的元素类型需要一个**类型变量**占位 ——
       * `[] ++ [1,2,3]` 才能把 `?n` 解成 int。
       *
       * key 由 `typeOfAst` 按**表达式位置**生成，跨轮次稳定
       * （`varAt` 对同一 key 返回同一个变量）。
       */
      (key, origin) => this.env.varAt(key, origin) as unknown as FieldType,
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
     * ① 能不能落进 `Cond`（存储形态）—— 与 lower 共用一份规则。
     *
     * 这是 **flow 的 if 专属**约束（条件要进 z3 证明）。模板的
     * `${if ...}` 是立即求值，不需要它。
     */
    for (const issue of unencodableIn(c)) {
      this.err(issue.pos, issue.message, issue.hint);
    }

    /*
     * ② 语义检查（含「整体必须是 bool」）——
     * 交给共用模块，与模板的 `${if ...}` 同一份规则。 —— 交给**共用模块**，与模板的 `${if ...}` 同一份规则。
     *
     * 早先这里是三个私有方法（verifyCompare / verifyElementOf /
     * verifyIsEmpty），模板侧则走 `Expr → Cond → checkCond`（转换失败
     * 就整个跳过）—— 两条路的覆盖范围不一致。现在合并成
     * `checkCondExpr`，**没有任何跳过分支**。
     */
    for (const issue of checkCondExpr(c, { typeOf: (e) => this.exprType(e) })) {
      this.err(issue.pos, issue.message, issue.hint);
    }

    /*
     * ④ 引用检查 —— 字段是否存在、调用是否合法。
     *
     * 语义模块只判「条件本身合不合理」，不查引用，所以这步仍要做。
     */
    this.verifyExpr(c);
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
  /** 宏表（兼容期，通常为空）。 */
  macros?: readonly { readonly name: string; readonly params: readonly string[]; readonly body: string }[],
  /** prompt 函数定义（来自 `<flow名>.promptfn` 独立文件，顺序无关）。 */
  promptFnDefs?: readonly PromptFnStmt[],
): CheckResult {
  return new Checker(contract, inputKey, macros, promptFnDefs).check(file);
}

/**
 * **单独检查一组 prompt 函数**（不涉及 flow）。
 *
 * 编排器/编辑器单独编译 `<flow名>.promptfn` 时用：只依赖场景契约（提供
 * `input.*` 字段类型），不需要整份 flow。返回的 errors 只含 promptfn 自身
 * 的问题（类型不符 / 返回不符 / 环依赖…）。
 */
export function checkPromptFns(
  promptFnDefs: readonly PromptFnStmt[],
  contract?: FlowContract,
): CheckResult {
  return new Checker(contract, "input", [], promptFnDefs).checkPromptFnsOnly();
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

/* ══════════════ 外部操作识别 ══════════════ */

/** 一个会产生节点 / 做外部 IO 的调用。 */
interface WorkerCall {
  readonly name: string;
  readonly pos: Pos;
}

/**
 * 收集表达式里所有「外部操作」（见 `verifyOneWorker`）。
 *
 * 判定：
 *
 *   llm.*                    外部（模型调用）
 *   prompt 模板               外部（一个 prompt 节点）
 *   注册函数                  外部（一次外部 IO）
 *   内建函数 / helper          不是 —— 继续递归进它的实参即可
 *
 * 模板内部的 `${...}` **不展开**：prompt 是另一门语言，里面的表达式由
 * 模板检查器单独负责，flow 的「一条语句一个外部操作」不适用于模板正文
 * （模板里也不可能出现 llm 调用 —— 那没有执行语义）。
 */
function collectWorkers(e: Expr, out: WorkerCall[] = []): WorkerCall[] {
  if (!e || typeof e !== "object") return out;

  switch (e.kind) {
    case "template":
      out.push({ name: "prompt", pos: e.pos });
      return out;

    case "call": {
      /* 内建函数与 helper 是纯值变换，递归实参即可 */
      const isBuiltin = getBuiltinFn(e.fn) !== undefined;
      const isHelper = helperTypeOf(e.fn) !== undefined || helperTypesAll().has(e.fn);
      const isRegistered = getFunction(e.fn) !== undefined;

      if (!isBuiltin && !isHelper && (isRegistered || e.fn.startsWith("llm."))) {
        out.push({ name: e.fn, pos: e.pos });
      }
      for (const a of e.args) {
        /* `returns=` 是**类型表达式**，不是值 —— 别递归进去 */
        if (a.name === "returns") continue;
        collectWorkers(a.value, out);
      }
      return out;
    }

    case "arith":
    case "concat":
      collectWorkers(e.left, out);
      collectWorkers(e.right, out);
      return out;

    case "index":
      collectWorkers(e.target, out);
      collectWorkers(e.index, out);
      return out;

    case "slice":
      collectWorkers(e.target, out);
      if (e.start) collectWorkers(e.start, out);
      if (e.end) collectWorkers(e.end, out);
      return out;

    case "attr":
      collectWorkers(e.target, out);
      return out;

    case "not":
      collectWorkers(e.inner, out);
      return out;

    case "and":
    case "or":
      for (const it of e.items) collectWorkers(it, out);
      return out;

    case "array":
      for (const it of e.items) collectWorkers(it, out);
      return out;

    case "object":
      /* 注意：`llm.object` 的 `returns=` 是**类型表达式**，不是值 —— 由
       * verifyCall 跳过，不会走到这里。这里只处理真正的对象字面量。 */
      for (const f of (e as { fields?: readonly { value: Expr }[] }).fields ?? []) {
        collectWorkers(f.value, out);
      }
      return out;

    default:
      return out;
  }
}

/* ══════════════ llm 参数分类 ══════════════ */

/**
 * `llm.*` 里**不走节点输入**的参数（值是字面量/表达式，不是字段源）。
 *
 * 这些由 lower 的 `llmSlots()` 直接读取，不需要「从哪个字段读」。
 */
const LLM_SLOT_ARGS = new Set([
  "profile",
  "model",
  "fallbackModel",
  "temperature",
  "maxRetries",
  "timeoutMs",
]);

/** 给报错用的表达式简述。 */
function describeExpr(e: Expr): string {
  switch (e.kind) {
    case "string":
      return "字符串字面量";
    case "number":
      return "数字字面量";
    case "bool":
      return "布尔字面量";
    case "null":
      return "null";
    case "call":
      return `函数调用 ${e.fn}(...)`;
    case "template":
      return "prompt 模板";
    case "arith":
      return "算术表达式";
    case "concat":
      return "拼接表达式";
    case "array":
      return "数组";
    case "object":
      return "对象字面量";
    default:
      return "表达式";
  }
}
