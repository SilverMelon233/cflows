/**
 * `.flow` 的语法分析器（chevrotain CstParser）。
 *
 * ## 为什么用 chevrotain 而不是手写递归下降
 *
 * 语法本身不复杂（约 30 个产生式），但 chevrotain 提供了三样手写容易写错的东西：
 *
 *   1. **错误信息带位置**：`Expected }` 能指到行列，不用自己拼
 *   2. **错误恢复**：一处写错不会让整个文件报不出后续错误
 *   3. **LL(k) 前瞻**：`x = ...` 与 `f(a=1)` 这类歧义用 lookahead 声明即可
 *
 * ## 关键字处理
 *
 * lexer 把所有词都切成 `Identifier`（见 lexer.ts 的文件头注释），所以这里
 * 用 `isKw(tok, "if")` 判断，而不是 `tok.tokenType === KwIf`。
 *
 * ## 本文件只产出 AST
 *
 * 不做类型检查、不做 lowering —— 那两步在 checker.ts / lower.ts。
 * 这样 parser 可以完全独立单测（输入源码、输出 AST，不依赖引擎）。
 */

import { EmbeddedActionsParser, type TokenType, type IToken } from "chevrotain";
import { err, ok, type Result } from "neverthrow";
import { fatal, type Failure } from "./failure.js";

import { allTokens, isKw, isPunct } from "./lexer.js";
import { getArrayFn } from "./array-fns.js";
import type {
  AssignStmt,
  CondExpr,
  Expr,
  FailStmt,
  FlowFile,
  IfStmt,
  Pos,
  Stmt,
  TypeExpr,
  ArithExpr,
  FieldRef,
  PromptFnStmt,
  PromptFnParam,
  PromptFnBody,
} from "./ast.js";
import type { FlowToken } from "./lexer.js";

/** 语法错误（含位置与「人话」提示）。 */
export interface ParseError {
  readonly line: number;
  readonly column: number;
  readonly message: string;
  readonly code?: import("./i18n.js").ErrorCode;
  readonly params?: Readonly<Record<string, string | number>>;
}


/** 从 token 取位置。 */
function posOf(tok: FlowToken): Pos {
  return {
    line: tok.startLine ?? 1,
    column: tok.startColumn ?? 1,
    ...(tok.endLine !== undefined ? { endLine: tok.endLine } : {}),
    ...(tok.endColumn !== undefined ? { endColumn: (tok.endColumn ?? 1) + 1 } : {}),
  };
}

/**
 * 解析器。
 *
 * 注意：chevrotain 的 rule 是**方法**，内部用 `this.CONSUME` / `this.SUBRULE`。
 * 产出 AST 的做法是在每个 rule 里手动构造对象（`this.ACTION` 不够灵活），
 * 所以这里用「rule 返回 CST、再用 visitor 转 AST」反而更啰嗦 ——
 * 直接在 rule 里 return 对象最直接。chevrotain 支持 rule 有返回值。
 */
class FlowParser extends EmbeddedActionsParser {
  /**
   * 自己收集的「语义层语法错误」（如 fail 的模式写错）。
   *
   * 不用 chevrotain 的 `this.errors` —— 那在 outputCst:false 模式下
   * 由框架内部管理，手工 push 的内容会被清掉（实测 errors 恒为 0）。
   */
  readonly semanticErrors: ParseError[] = [];

  constructor() {
    super(allTokens as TokenType[], {
      /*
       * 关掉错误恢复。
       *
       * EmbeddedActionsParser 里 rule 直接返回值（不是 CST），而 recovery
       * 的实现假设每层都有 CST 节点可挂 —— 遇到语法错误时会在
       * findReSyncTokenType 里访问不存在的 CST，抛出更难懂的异常。
       *
       * 关掉后错误直接以 MismatchedTokenException 的形式进 errors 数组，
       * 位置信息完整，报错更准确。代价是只报第一个错误 —— 对 `.flow`
       * 这种规模的文件足够（修完第一个往往就顺了）。
       */
      recoveryEnabled: false,
      nodeLocationTracking: "full",

    });
    this.performSelfAnalysis();
  }

  /**
   * 类型化的 SUBRULE。
   *
   * chevrotain 的 `SUBRULE` 声明返回 `CstNode`（假定你走 CST+visitor），
   * 但本项目直接在 rule 里 return AST —— 这是支持的能力，只是类型没覆盖。
   * 这里断言一次，让所有调用点都有正确类型。
   */
  /**
   * 类型化的子规则调用。
   *
   * `SUBRULE` 内部就是 `subruleInternal(rule, 0)`。第一个参数 0 是「调用点
   * 序号」，用于错误恢复时区分同一 rule 内的多个调用位置 —— 但它**不是**
   * 必需唯一的：传同一个 0 多次完全合法（chevrotain 只在 `.d.ts` 里用
   * SUBRULE1/2 做类型糖）。
   *
   * 所以直接调 SUBRULE 即可，不需要手写编号。
   */
  private subTyped<T>(rule: unknown): T {
    return (this.SUBRULE as unknown as (r: unknown) => T)(rule);
  }

  /* ══════════════ 公开入口：供模板插值复用 ══════════════ */

  /**
   * 解析「表达式代码」—— 模板 `${...}` 里的单个表达式。
   *
   * 与 `interpCode` 的区别：这里只解析**值/条件表达式**，不处理
   * `for` / `if` 块（那些由 template-render 的 classifyInterp 处理）。
   */
  public expressionOnly: () => Expr = this.RULE("expressionOnly", (): Expr => {
    /* `condExpr` 是 `expr` 的超集，一条规则覆盖值与条件两种形态 */
    return this.subTyped<Expr>(this.condExpr);
  });

  /* ══════════════ 文件 ══════════════ */

  public flowFile: () => FlowFile = this.RULE("flowFile", (): FlowFile => {
    const stmts: Stmt[] = [];
    while (!this.isAtEnd()) {
      /* 允许空语句（多余的 `;`） */
      if (isPunct(this.LA(1), "Semicolon")) {
        this.CONSUME(allTokens.find((t) => t.name === "Semicolon") as TokenType);
        continue;
      }
      stmts.push(this.subTyped<Stmt>(this.statement));
    }
    return { stmts };
  });

  /* ══════════════ 语句 ══════════════ */

  private statement = this.RULE("statement", (): Stmt => {
    /*
     * `input` 既是**语句关键字**，也是**字段前缀**（契约的输入根）。
     *
     *   input input.history;                    ← 语句：声明整个契约挂哪
     *   input.students = students;              ← 赋值：写一个普通字段
     *
     * 只看首 token 会把后者误判成语句。区别在于**第二个 token**：
     *
     *   input <ident>           → 语句
     *   input . <ident>         → 路径赋值
     *   input . <ident> = ...   → 路径赋值
     */
    /*
     * `prompt_macro` **不是 `.flow` 语法**。
     *
     * 宏有独立的文件格式 `.prompt-macros`（见 `macros.ts`）。这里不解析它，
     * 而是走到 `assignStmt` → 报语法错误；`parseFlow` 之后会把
     * 「以 prompt_macro 开头」的行识别出来，换成**可操作的迁移提示**。
     */
    if (isKw(this.LA(1), "if")) return this.subTyped<IfStmt>(this.ifStmt);
    if (isKw(this.LA(1), "fail")) return this.subTyped<FailStmt>(this.failStmt);
    return this.subTyped<AssignStmt>(this.assignStmt);
  });

  /**
   * `.promptfn` 文件的入口：解析一串 `promptfn` 定义直到 EOF。
   *
   * promptfn **不是 `.flow` 语句** —— 它在独立文件 `<flow名>.promptfn` 里，
   * 每行以 `promptfn` 关键字开头。这个入口单独解析它，互不干扰。
   */
  public promptFnFile: () => PromptFnStmt[] = this.RULE("promptFnFile", (): PromptFnStmt[] => {
    const fns: PromptFnStmt[] = [];
    while (!this.isAtEnd()) {
      /* 允许空语句（多余 `;`） */
      if (isPunct(this.LA(1), "Semicolon")) {
        this.CONSUME(SemicolonTok);
        continue;
      }
      fns.push(this.subTyped<PromptFnStmt>(this.promptFnStmt));
    }
    return fns;
  });

  /**
   * `promptfn name(p: 类型, q: 类型) -> 返回类型: 函数体`
   *
   * 返回类型省略 = str（只能配模板体）。函数体是 `'''...'''` 模板或单个表达式。
   */
  private promptFnStmt = this.RULE("promptFnStmt", (): PromptFnStmt => {
    const kw = this.CONSUME(IdentTok); /* promptfn */
    const nameTok = this.CONSUME2(IdentTok);
    this.CONSUME(LParenTok);
    const params: PromptFnParam[] = [];
    if (!isPunct(this.LA(1), "RParen")) {
      params.push(this.subTyped<PromptFnParam>(this.promptFnParam));
      while (isPunct(this.LA(1), "Comma")) {
        this.CONSUME(CommaTok);
        if (isPunct(this.LA(1), "RParen")) break;
        params.push(this.subTyped<PromptFnParam>(this.promptFnParam));
      }
    }
    this.CONSUME(RParenTok);

    /* 可选返回绑定：`-> 字段[.路径]` */
    let returnBind: string | null = null;
    let returnPos: Pos | null = null;
    if (isPunct(this.LA(1), "Arrow")) {
      this.CONSUME(ArrowTok);
      const r = this.subTyped<{ path: string; pos: Pos }>(this.bindRef);
      returnBind = r.path;
      returnPos = r.pos;
    }

    this.CONSUME(ColonTok);

    /* 函数体：`'''` 开头是模板体；否则单个表达式 */
    let body: PromptFnBody;
    if (isPunct(this.LA(1), "TripleTemplate")) {
      const t = this.subTyped<Expr>(this.templateExpr);
      body = { kind: "template", body: (t as Extract<Expr, { kind: "template" }>).body, pos: t.pos };
    } else {
      const e = this.subTyped<Expr>(this.expr);
      body = { kind: "expr", value: e, pos: e.pos };
    }
    /* 定义末尾可选分号 */
    if (isPunct(this.LA(1), "Semicolon")) this.CONSUME(SemicolonTok);

    return {
      kind: "promptfn",
      name: nameTok.image,
      params,
      returnBind,
      returnPos,
      body,
      pos: posOf(kw),
    };
  });

  /** 参数：`name: 字段路径` */
  private promptFnParam = this.RULE("promptFnParam", (): PromptFnParam => {
    const nameTok = this.CONSUME(IdentTok);
    this.CONSUME(ColonTok);
    const bind = this.subTyped<{ path: string; pos: Pos }>(this.bindRef);
    return { name: nameTok.image, bind: bind.path, pos: posOf(nameTok) };
  });

  /**
   * 字段绑定引用：`input.facts`、`input.answerRecords.questions[0]`。
   *
   * 只在 promptfn 的「参数类型 / 返回类型」位置使用 —— 表示「类型与这里
   * 指向的字段相同」。`[0]` 表示取该数组的元素类型。
   */
  private bindRef = this.RULE("bindRef", (): { path: string; pos: Pos } => {
    const start = this.CONSUME(IdentTok);
    let path = start.image;
    let isArrayElem = false;
    for (;;) {
      if (isPunct(this.LA(1), "Dot") && isPunct(this.LA(2), "Identifier")) {
        this.CONSUME(DotTok);
        path += "." + this.CONSUME2(IdentTok).image;
        continue;
      }
      if (isPunct(this.LA(1), "LBracket")) {
        /* 只支持 [0]：取元素类型 */
        this.CONSUME(LBracketTok);
        this.CONSUME(NumberLiteralTok);
        this.CONSUME(RBracketTok);
        isArrayElem = true;
        continue;
      }
      break;
    }
    return { path: isArrayElem ? `${path}[]` : path, pos: posOf(start) };
  });

  
  /**
   * `if cond { ... } else if cond { ... } else { ... }`
   */
  /**
   * `if cond: stmt` —— 单语句、无 else。
   *
   * ## 为什么没有大括号、没有 else
   *
   * 一个 `if` 只管**一条**语句，这样 AST 是平的、图是链式的、编辑器点
   * 一个 if 就编辑那一条。要表达「两个分支」就写两条独立 if，条件里
   * 自己取反：
   *
   * ```text
   * if input.kind == "a": output.text = prompt `A`;
   * if !(input.kind == "a"): output.text = prompt `B`;
   * ```
   *
   * ## 体不可能是 if
   *
   * 禁止 `if a: if b: stmt` —— 那样「单语句」就不彻底了，而且等价写法
   * 是 `if a && b: stmt`（lower 本来就合并成 `all(a, b)`）。这里在解析
   * 时直接报错，而不是悄悄接受。
   */
  private ifStmt = this.RULE("ifStmt", (): IfStmt => {
    const start = this.CONSUME(IdentTok);
    const cond = this.subTyped<CondExpr>(this.condExpr);
    this.CONSUME(ColonTok);

    if (isKw(this.LA(1), "if")) {
      this.addParseError(
        "if 后面只能接一条普通语句，不能再接 if",
        this.LA(1),
      );
    }

    const body = this.subTyped<Stmt>(this.statement);
    return { kind: "if", cond, body, pos: posOf(start) };
  });

  /**
   * `fail retryable "质检未通过：{qc.issues}";`
   */
  private failStmt = this.RULE("failStmt", (): FailStmt => {
    const start = this.CONSUME(IdentTok);
    const modeTok = this.CONSUME2(IdentTok);
    /*
     * 模式非法时不 throw（业务层禁止抛异常）—— 归一成 critical，
     * 并把错误记到 parser 的 errors 里，由 parseFlow 汇总成 ParseError。
     */
    const validMode =
      modeTok.image === "critical" || modeTok.image === "retryable";
    if (!validMode) {
      this.addParseError(
        `fail 的模式必须是 critical 或 retryable，实际是 ${modeTok.image}`,
        modeTok,
      );
    }
    const msgTok = this.CONSUME(StringLiteralTok);
    const message = unescapeString(msgTok.image);
    this.consumeSemicolon();
    return {
      kind: "fail",
      mode: (validMode ? modeTok.image : "critical") as "critical" | "retryable",
      message,
      interpolates: extractInterpolations(message),
      pos: posOf(start),
    };
  });

  /**
   * 赋值语句 —— `.flow` 里一切产出的来源。
   *
   *   `a = expr;`
   *   `a.b.c = expr;`
   *
   * **左侧必须是单个目标**。早先支持 `a, b = f(x)` 这种多输出解包，
   * 但那是唯一一处让「一条语句产出一个值」出现例外的地方：
   *
   *   · 图上要画成「一条语句写多个字段」，与「一个节点一个产出」冲突
   *   · 编辑器没法单独改某个目标（改一个就得重写整行）
   *   · 读者看不出 `a` 和 `b` 来自同一个函数的哪两个输出
   *
   * 统一成两步：
   *
   *     r = f(x);       ← 一次调用，产出一个值
   *     a = r.a;        ← 取字段，一步一个
   *
   * 右侧是表达式或条件（`x = a > 0` 这种布尔赋值）。
   */
  private assignStmt = this.RULE("assignStmt", (): AssignStmt => {
    const start = posOf(this.LA(1));
    const targets: { path: string; pos: Pos }[] = [];

    targets.push(this.parsePathWithPos());

    this.CONSUME(AssignTok);
    /*
     * 右侧统一走 `condExpr` —— 它是 `expr` 的**超集**（多一层比较/逻辑）。
     *
     * 早先这里靠 `startsCond()` 前瞻扫描来决定走哪条，但那只认 8 个
     * 算子关键字，于是 `ok = x isEmpty`、`ok = a + b > 5` 都会走错分支。
     */
    const value = this.subTyped<Expr>(this.condExpr);
    this.consumeSemicolon();

    return { kind: "assign", targets, value, pos: start };
  });

  /* ══════════════ 表达式 ══════════════ */

  /**
   * 值表达式。
   *
   * `prompt \`...\`` 是特例：它带 `.format(...)` 后缀。
   */
  /*
   * ══════════ 算术表达式 ══════════
   *
   * 优先级（低 → 高）：
   *
   *   + -            （左结合）
   *   * /            （左结合）
   *   **             （右结合）
   *   一元 -          （前缀）
   *   原子
   *
   * 只做**数值**运算 —— 操作数类型在 checker 里校验。
   */
  /** 值表达式的完整入口：先算算术。 */
  /** 值表达式的完整入口：先算拼接（`<>` / `++`），再算算术。 */
  private expr = this.RULE("expr", (): Expr => this.subTyped<Expr>(this.concatExpr));

  /**
   * 拼接：`a <> b`（字符串）/ `a ++ b`（数组）。
   *
   * 优先级**低于算术**、**高于比较**：
   *
   *   `"x" <> 1 + 2`   →  `"x" <> 3`      （先算术）
   *   `a <> b == c`    →  由比较层处理
   *
   * 左结合。
   */
  private concatExpr = this.RULE("concatExpr", (): Expr => {
    let left = this.subTyped<Expr>(this.arithAdd);
    for (;;) {
      const t = this.LA(1);
      let op: "<>" | "++" | null = null;
      let tok = LtGtTok;
      if (isPunct(t, "LtGt")) { op = "<>"; tok = LtGtTok; }
      else if (isPunct(t, "PlusPlus")) { op = "++"; tok = PlusPlusTok; }
      if (op === null) break;

      const p = posOf(t);
      this.CONSUME(tok);
      const right = this.subTyped<Expr>(this.arithAdd);
      left = { kind: "concat", op, left, right, pos: p };
    }
    return left;
  });

  private arithExpr = this.RULE("arithExpr", (): Expr => {
    return this.subTyped<Expr>(this.arithAdd);
  });

  /** `a + b` / `a - b` */
  private arithAdd = this.RULE("arithAdd", (): Expr => {
    let left = this.subTyped<Expr>(this.arithMul);
    for (;;) {
      const t = this.LA(1);
      if (!isPunct(t, "Plus") && !isPunct(t, "Minus")) break;
      const op = isPunct(t, "Plus") ? "+" : "-";
      const p = posOf(t);
      this.CONSUME(isPunct(t, "Plus") ? PlusTok : MinusTok);
      const right = this.subTyped<Expr>(this.arithMul);
      left = { kind: "arith", op, left, right, pos: p };
    }
    return left;
  });

  /**
   * `a * b` / `a / b` / `a // b` / `a % b`
   *
   * 四者同一优先级（左结合）。
   */
  private arithMul = this.RULE("arithMul", (): Expr => {
    let left = this.subTyped<Expr>(this.arithPow);
    for (;;) {
      const t = this.LA(1);
      let op: ArithExpr["op"] | null = null;
      let tok = StarTok;
      if (isPunct(t, "Star")) { op = "*"; tok = StarTok; }
      else if (isPunct(t, "SlashSlash")) { op = "//"; tok = SlashSlashTok; }
      else if (isPunct(t, "Slash")) { op = "/"; tok = SlashTok; }
      else if (isPunct(t, "Percent")) { op = "%"; tok = PercentTok; }
      if (op === null) break;

      const p = posOf(t);
      this.CONSUME(tok);
      const right = this.subTyped<Expr>(this.arithPow);
      left = { kind: "arith", op, left, right, pos: p };
    }
    return left;
  });

  /**
   * `a ** b` —— **右结合**（`2 ** 3 ** 2` = `2 ** 9`）。
   */
  private arithPow = this.RULE("arithPow", (): Expr => {
    const left = this.subTyped<Expr>(this.arithUnary);
    const t = this.LA(1);
    if (!isPunct(t, "StarStar")) return left;
    const p = posOf(t);
    this.CONSUME(StarStarTok);
    const right = this.subTyped<Expr>(this.arithPow); /* 右结合：递归自己 */
    return { kind: "arith", op: "**", left, right, pos: p };
  });

  /** 一元负号：`-x` */
  private arithUnary = this.RULE("arithUnary", (): Expr => {
    const t = this.LA(1);
    if (isPunct(t, "Minus")) {
      const p = posOf(t);
      this.CONSUME(MinusTok);
      const inner = this.subTyped<Expr>(this.arithUnary);
      /*
       * `-x` 表示成 `0 - x` —— AST 里不引入一元运算节点，
       * 求值与类型检查都复用二元减法。
       */
      return { kind: "arith", op: "-", left: { kind: "number", value: 0, pos: p }, right: inner, pos: p };
    }
    /*
     * 原子层调 `exprAtom`，**不能调 `expr`** —— 后者就是 arithAdd，
     * 会形成 `arithUnary → expr → arithAdd → … → arithUnary` 的左递归。
     */
    return this.subTyped<Expr>(this.exprAtom);
  });

  /** 原子表达式（不含算术、不含索引后缀）。 */
  private exprPrimary = this.RULE("exprPrimary", (): Expr => {
    const tok = this.LA(1);
    const p = posOf(tok);

    if (isKw(tok, "true")) { this.CONSUME(IdentTok); return { kind: "bool", value: true, pos: p }; }
    if (isKw(tok, "false")) { this.CONSUME2(IdentTok); return { kind: "bool", value: false, pos: p }; }
    if (isKw(tok, "null")) { this.CONSUME3(IdentTok); return { kind: "null", pos: p }; }

    /*
     * `.field` —— **元素相对投影**（数组函数的参数里用）。
     * 如 `sortBy(plans, .startTime)` 的 `.startTime`。
     * 只在数组函数的参数语境合法，checker 负责拦截裸用。
     */
    if (isPunct(tok, "Dot") && isPunct(this.LA(2), "Identifier")) {
      this.CONSUME(DotTok);
      const seg = this.CONSUME(IdentTok);
      return { kind: "proj", field: seg.image, pos: p };
    }

    if (isPunct(tok, "StringLiteral")) {
      this.CONSUME(StringLiteralTok);
      return { kind: "string", value: unescapeString(tok.image), pos: p };
    }
    if (isPunct(tok, "NumberLiteral")) {
      this.CONSUME(NumberLiteralTok);
      return { kind: "number", value: Number(tok.image), pos: p };
    }
    /*
     * `prompt \`...\`` —— `prompt` 是前缀关键字，紧跟模板字面量。
     *
     * 它不是函数调用（没有括号），也不是字段引用（不会有 `prompt.xxx`），
     * 所以必须在 callOrField 之前拦下来。
     */
    if (
      isKw(tok, "prompt") &&
      (isPunct(this.LA(2), "TemplateLiteral") || isPunct(this.LA(2), "TripleTemplate"))
    ) {
      this.CONSUME(IdentTok);
      return this.subTyped<Expr>(this.templateExpr);
    }
    if (isPunct(tok, "TemplateLiteral") || isPunct(tok, "TripleTemplate")) {
      return this.subTyped<Expr>(this.templateExpr);
    }
    /*
     * 括号：`(a + b) * c`。
     *
     * 内部走完整 `expr`（含算术与比较），所以括号能改变优先级，
     * 也能包住条件表达式。
     */
    if (isPunct(tok, "LParen")) {
      this.CONSUME(LParenTok);
      const inner = this.subTyped<Expr>(this.expr);
      this.CONSUME(RParenTok);
      return inner;
    }
    if (isPunct(tok, "LBracket")) {
      return this.subTyped<Expr>(this.arrayLit);
    }
    if (isPunct(tok, "LBrace")) {
      return this.subTyped<Expr>(this.objectLit);
    }
    /* 标识符：函数调用，或字段引用 */
    if (isPunct(tok, "Identifier")) {
      return this.subTyped<Expr>(this.callOrField);
    }

    /* 无法识别的 token —— 消费掉避免死循环 */
    this.CONSUME4(IdentTok);
    return { kind: "null", pos: p };
  });

  /**
   * 原子 + 索引/切片后缀：`arr[1]`、`arr[-1]`、`arr[1:-1]`、`arr[:2]`。
   *
   * 后缀可连用（`matrix[0][1]`），左结合。
   */
  private exprAtom = this.RULE("exprAtom", (): Expr => {
    let base = this.subTyped<Expr>(this.exprPrimary);

    while (isPunct(this.LA(1), "LBracket")) {
      const open = this.CONSUME(LBracketTok);
      const p = posOf(open);

      /* `arr[]` 是写错了 —— 当成没有后缀 */
      if (isPunct(this.LA(1), "RBracket")) {
        this.CONSUME(RBracketTok);
        break;
      }

      /* `arr[:end]` —— 起点省略 */
      if (isPunct(this.LA(1), "Colon")) {
        this.CONSUME(ColonTok);
        const endExpr = this.subTyped<Expr>(this.expr);
        this.CONSUME(RBracketTok);
        base = { kind: "slice", target: base, end: endExpr, pos: p };
        continue;
      }

      const first = this.subTyped<Expr>(this.expr);

      /* `arr[start:]` / `arr[start:end]` */
      if (isPunct(this.LA(1), "Colon")) {
        this.CONSUME(ColonTok);
        if (isPunct(this.LA(1), "RBracket")) {
          this.CONSUME(RBracketTok);
          base = { kind: "slice", target: base, start: first, pos: p };
          continue;
        }
        const endExpr = this.subTyped<Expr>(this.expr);
        this.CONSUME(RBracketTok);
        base = { kind: "slice", target: base, start: first, end: endExpr, pos: p };
        continue;
      }

      /* `arr[i]` */
      this.CONSUME(RBracketTok);
      base = { kind: "index", target: base, index: first, pos: p };

      /*
       * 索引之后可能紧跟字段访问：`students[0].nickname`。
       *
       * 再走一次 `.ident` 循环 —— 每段变成一次 `attr` 取字段。
       */
      while (isPunct(this.LA(1), "Dot") && isPunct(this.LA(2), "Identifier")) {
        this.CONSUME(DotTok);
        const seg = this.CONSUME2(IdentTok);
        base = { kind: "attr", target: base, field: seg.image, pos: posOf(seg) };
      }
    }

    return base;
  });

  /** `[a, b, c]` */
  private arrayLit = this.RULE("arrayLit", (): Expr => {
    const start = this.CONSUME(LBracketTok);
    const items: Expr[] = [];
    if (!isPunct(this.LA(1), "RBracket")) {
      items.push(this.subTyped<Expr>(this.expr));
      while (isPunct(this.LA(1), "Comma")) {
        this.CONSUME(CommaTok);
        if (isPunct(this.LA(1), "RBracket")) break; /* 允许尾逗号 */
        items.push(this.subTyped<Expr>(this.expr));
      }
    }
    this.CONSUME(RBracketTok);
    return { kind: "array", items, pos: posOf(start) };
  });

  /** `{a: 1, b: "x"}` */
  private objectLit = this.RULE("objectLit", (): Expr => {
    const start = this.CONSUME(LBraceTok);
    const fields: { key: string; value: Expr; pos: Pos }[] = [];
    if (!isPunct(this.LA(1), "RBrace")) {
      fields.push(this.subTyped<{ key: string; value: Expr; pos: Pos }>(this.objectField));
      while (isPunct(this.LA(1), "Comma")) {
        this.CONSUME(CommaTok);
        if (isPunct(this.LA(1), "RBrace")) break;
        fields.push(this.subTyped<{ key: string; value: Expr; pos: Pos }>(this.objectField));
      }
    }
    this.CONSUME(RBraceTok);
    return { kind: "object", fields, pos: posOf(start) };
  });

  private objectField = this.RULE("objectField", (): { key: string; value: Expr; pos: Pos } => {
    const keyTok = this.CONSUME(IdentTok);
    this.CONSUME(ColonTok);
    const value = this.subTyped<Expr>(this.expr);
    return { key: keyTok.image, value, pos: posOf(keyTok) };
  });

  /**
   * 模板字面量，两种定界符：
   *
   *   三引号（推荐）  正文原样，内部可写反引号与 ${}，只有连续三个单引号要避开
   *   反引号（兼容）  正文里的反引号要转义成 \`
   *
   * 后面可以跟 `.format(a = x, b = y)` 声明局部别名。
   */
  private templateExpr = this.RULE("templateExpr", (): Expr => {
    const isTriple = isPunct(this.LA(1), "TripleTemplate");
    const start = this.CONSUME(isTriple ? TripleTemplateTok : TemplateLiteralTok);
    /*
     * 去掉首尾反引号，只解两种转义：
     *
     *   \`  → `     正文里常有 markdown 代码块，不转义就没法写
     *   \\  → \
     *
     * **其他反斜杠序列原样保留** —— 模板是「内容」不是「值」，
     * `\n` 应当让模型看到这两个字符，而不是变成换行。
     * （对照：普通字符串 `"..."` 里 `\n` 会转成换行。）
     */
    const body = isTriple
      ? tripleBody(start.image.slice(3, -3))
      : start.image.slice(1, -1).replace(/\\([`\\])/g, "$1");
    const format: { name: string; value: Expr; pos: Pos }[] = [];

    /* `.format(...)` 可选 */
    if (
      isPunct(this.LA(1), "Dot") &&
      isKw(this.LA(2), "format")
    ) {
      this.CONSUME(DotTok);
      this.CONSUME(IdentTok); /* format */
      this.CONSUME(LParenTok);
      if (!isPunct(this.LA(1), "RParen")) {
        format.push(this.subTyped<{ name: string; value: Expr; pos: Pos }>(this.kwArg));
        while (isPunct(this.LA(1), "Comma")) {
          this.CONSUME(CommaTok);
          if (isPunct(this.LA(1), "RParen")) break;
          format.push(this.subTyped<{ name: string; value: Expr; pos: Pos }>(this.kwArg));
        }
      }
      this.CONSUME(RParenTok);
    }

    return { kind: "template", body, format, pos: posOf(start) };
  });

  /** `name = expr`（关键字参数，也用于 .format） */
  private kwArg = this.RULE("kwArg", (): { name: string; value: Expr; pos: Pos } => {
    const nameTok = this.CONSUME(IdentTok);
    this.CONSUME(AssignTok);
    /*
     * 普通关键字参数是**值表达式**。`returns=` 不经过这里 —— 它是类型，
     * 由 `callExpr` 单独解析进 `CallExpr.returns`（见那里的注释）。
     */
    const value = this.subTyped<Expr>(this.expr);
    return { name: nameTok.image, value, pos: posOf(nameTok) };
  });

  /**
   * 类型表达式 —— 对应 FieldType 的 7 个 kind：
   *
   *   str / int / float / bool          标量
   *   enum("a", "b")                     枚举
   *   [T]                                数组
   *   {a: T, b: U}                       object
   *   T?                                 可空
   *
   * 与值语法的区别：没有函数调用、没有模板、没有字段引用。
   */
  private typeExpr = this.RULE("typeExpr", (): TypeExpr => {
    const base = this.subTyped<TypeExpr>(this.typeAtom);
    /* `T?` —— 可空后缀 */
    if (isPunct(this.LA(1), "Question")) {
      this.CONSUME(QuestionTok);
      return { ...base, nullish: true };
    }
    return base;
  });

  private typeAtom = this.RULE("typeAtom", (): TypeExpr => {
    const tok = this.LA(1);

    /* [T] */
    if (isPunct(tok, "LBracket")) {
      this.CONSUME(LBracketTok);
      const items = this.subTyped<TypeExpr>(this.typeExpr);
      this.CONSUME(RBracketTok);
      return { kind: "array", items };
    }

    /* {a: T, b: U} */
    if (isPunct(tok, "LBrace")) {
      this.CONSUME(LBraceTok);
      const fields: Record<string, TypeExpr> = {};
      let first = true;
      while (!isPunct(this.LA(1), "RBrace")) {
        if (!first) {
          this.CONSUME(CommaTok);
          /* 允许尾逗号：`{a: str,}` */
          if (isPunct(this.LA(1), "RBrace")) break;
        }
        first = false;
        const keyTok = this.CONSUME(IdentTok);
        this.CONSUME(ColonTok);
        fields[keyTok.image] = this.subTyped<TypeExpr>(this.typeExpr);
      }
      this.CONSUME(RBraceTok);
      return { kind: "object", fields };
    }

    /* 标识符开头的：标量 / enum(...) */
    const nameTok = this.CONSUME(IdentTok);
    const name = nameTok.image;

    if (name === "enum") {
      this.CONSUME(LParenTok);
      const values: string[] = [];
      if (!isPunct(this.LA(1), "RParen")) {
        values.push(unescapeString(this.CONSUME(StringLiteralTok).image));
        while (isPunct(this.LA(1), "Comma")) {
          this.CONSUME(CommaTok);
          values.push(unescapeString(this.CONSUME2(StringLiteralTok).image));
        }
      }
      this.CONSUME(RParenTok);
      return { kind: "enum", values };
    }

    if (name === "str" || name === "int" || name === "float" || name === "bool") {
      return { kind: name };
    }

    this.addParseError(
      `未知类型 ${name}（可用：str / int / float / bool / enum(...) / [...] / {...}）`,
      nameTok,
    );
    return { kind: "str" };
  });

  /**
   * 标识符开头：函数调用 `f(a=1)`，或字段引用 `input.history`。
   *
   * 区别只看「后面是否紧跟 `(`」。
   */
  private callOrField = this.RULE("callOrField", (): Expr => {
    const start = this.CONSUME(IdentTok);
    let name = start.image;

    /*
     * 收集所有 `.segment`。函数名可以任意深度（`a.b.c(...)`）——
     * 之前只收一层，`no.such.function()` 会在第三段报错。
     *
     * 但字段路径也是这个形状（`input.history.messages`），
     * 所以先全部收下来，再看后面有没有 `(` 决定是调用还是字段。
     */
    const segs: string[] = [];
    while (isPunct(this.LA(1), "Dot") && isPunct(this.LA(2), "Identifier")) {
      this.CONSUME(DotTok);
      segs.push(this.CONSUME2(IdentTok).image);

    }
    const fullName = [name, ...segs].join(".");

    if (isPunct(this.LA(1), "LParen")) {
      name = fullName;
      /*
       * 函数调用。
       *
       * ## 两种参数形式
       *
       *   helper 用**位置**参数：`joinLines(historyLines(x, 20))`
       *   function 用**关键字**参数：`kb.search(query=q, history=h)`
       *
       * 靠「标识符后是否紧跟 `=`」区分。位置参数用下标当名字（`"0"`），
       * 由 checker 按位置对应 helper 的 args 声明。
       */
      this.CONSUME(LParenTok);
      const args: { name: string; value: Expr; pos: Pos }[] = [];
      let returns: { type: TypeExpr; pos: Pos } | undefined;
      let positional = 0;
      /* 数组高阶函数：谓词参数按 condExpr 解析 */
      const isArrayFnArg = getArrayFn(name) !== undefined;
      const readArg = (): void => {
        /* `returns =` → 类型表达式，存进 CallExpr.returns（不进 args） */
        if (
          isPunct(this.LA(1), "Identifier") &&
          (this.LA(1) as { image?: string }).image === "returns" &&
          isPunct(this.LA(2), "Assign")
        ) {
          const at = posOf(this.LA(1));
          this.CONSUME(IdentTok);
          this.CONSUME(AssignTok);
          returns = { type: this.subTyped<TypeExpr>(this.typeExpr), pos: at };
          return;
        }
        /* `name =` → 关键字参数 */
        if (isPunct(this.LA(1), "Identifier") && isPunct(this.LA(2), "Assign")) {
          args.push(this.subTyped<{ name: string; value: Expr; pos: Pos }>(this.kwArg));
          return;
        }
        /*
         * 否则是位置参数。
         *
         * 数组高阶函数（map/filter/sortBy/count/findFirst）的第 2 参是
         * 「谓词」（`.field op value`），要按 `condExpr` 解析（含比较/逻辑）；
         * 其余按普通 `expr`。
         */
        const at = posOf(this.LA(1));
        const value = isArrayFnArg
          ? this.subTyped<Expr>(this.condExpr)
          : this.subTyped<Expr>(this.expr);
        args.push({ name: String(positional++), value, pos: at });
      };

      if (!isPunct(this.LA(1), "RParen")) {
        readArg();
        while (isPunct(this.LA(1), "Comma")) {
          this.CONSUME(CommaTok);
          if (isPunct(this.LA(1), "RParen")) break;
          readArg();
        }
      }
      this.CONSUME(RParenTok);

      /*
       * 取字段：`.field`（只认**一层**）。
       *
       * 第二层 `.` 不在这里吃 —— 让语法分析直接失败。多层投影
       * （`f(x).a.b`）在类型、lower、求值三处都要下钻，收益却只是
       * 省一条赋值。语言统一成「先赋值，再取字段」。
       *
       * 函数调用上的这一层由 checker 报「语义错误」（带提示），
       * 因为需要知道调的是不是注册函数。
       */
      let project: string | undefined;
      if (isPunct(this.LA(1), "Dot") && isPunct(this.LA(2), "Identifier")) {
        this.CONSUME2(DotTok);
        project = this.CONSUME3(IdentTok).image;
      }

      /* 非空断言 */
      let nonNull = false;
      if (isPunct(this.LA(1), "Bang")) {
        this.CONSUME(BangTok);
        nonNull = true;
      }

      return {
        kind: "call",
        fn: name,
        args,
        ...(returns !== undefined ? { returns } : {}),
        ...(project !== undefined ? { project } : {}),
        nonNull,
        pos: posOf(start),
      };
    }

    /* 字段路径（segs 已收集完） */
    const path = fullName;
    let nonNull = false;
    if (isPunct(this.LA(1), "Bang")) {
      this.CONSUME2(BangTok);
      nonNull = true;
    }
    return { kind: "field", path, nonNull, pos: posOf(start) };
  });

  /* ══════════════ 条件（布尔表达式） ══════════════ */

  /*
   * ## 条件就是表达式
   *
   * 条件不再是平行语法，而是**在通用表达式之上加一层**：
   *
   *   condExpr   := condAnd { `||` condAnd }            → or
   *   condAnd    := condNot { `&&` condNot }             → and
   *   condNot    := `!` condNot | `(` condExpr `)` | comparison
   *   comparison := additive [ 比较符 additive ] | additive `elementOf` ... | additive `isEmpty`
   *
   * 这样模板里的 `${if a + b > 5}` 天然可用（`a + b` 走 additive），
   * 而 flow 的 `if len(x) > 0` 也能解析 —— 能不能落进 `Cond`（存储）
   * 是 checker / lower 的事，不是语法的事。
   */

  /** `c1 || c2` */
  private condExpr = this.RULE("condExpr", (): Expr => {
    const start = posOf(this.LA(1));
    const items: Expr[] = [this.subTyped<Expr>(this.condAnd)];
    while (isPunct(this.LA(1), "OrOr")) {
      this.CONSUME(OrOrTok);
      items.push(this.subTyped<Expr>(this.condAnd));
    }
    return items.length === 1 ? items[0]! : { kind: "or", items, pos: start };
  });

  /** `c1 && c2` */
  private condAnd = this.RULE("condAnd", (): Expr => {
    const start = posOf(this.LA(1));
    const items: Expr[] = [this.subTyped<Expr>(this.condNot)];
    while (isPunct(this.LA(1), "AndAnd")) {
      this.CONSUME(AndAndTok);
      items.push(this.subTyped<Expr>(this.condNot));
    }
    return items.length === 1 ? items[0]! : { kind: "and", items, pos: start };
  });

  /** `!c` */
  private condNot = this.RULE("condNot", (): Expr => {
    const start = posOf(this.LA(1));
    if (isPunct(this.LA(1), "Bang")) {
      this.CONSUME(BangTok);
      return { kind: "not", inner: this.subTyped<Expr>(this.condNot), pos: start };
    }
    if (isPunct(this.LA(1), "LParen")) {
      this.CONSUME(LParenTok);
      const inner = this.subTyped<Expr>(this.condExpr);
      this.CONSUME(RParenTok);
      return inner;
    }
    return this.subTyped<Expr>(this.comparison);
  });

  /**
   * `a op b` / `x elementOf container` / `x isEmpty` / 裸表达式。
   *
   * 左侧先走**完整的算术/拼接链** —— 所以 `a + b > 5` 自然成立。
   */
  private comparison = this.RULE("comparison", (): Expr => {
    const start = posOf(this.LA(1));
    const left = this.subTyped<Expr>(this.concatExpr);

    /*
     * `x isEmpty` —— **一元算子**，没有右操作数。
     * 必须在比较符判断**之前**处理，否则 `isEmpty` 会被当字段名。
     */
    if (isKw(this.LA(1), "isEmpty")) {
      this.CONSUME4(IdentTok);
      return { kind: "isEmpty", left, pos: start };
    }

    /*
     * `x elementOf container`
     *
     * 表面语法是数学写法（元素在左）；lower 时把容器填进 Cond 的 field。
     * `subsetOf` 不在这里 —— 它是内建函数（值位置）。
     */
    if (isKw(this.LA(1), "elementOf")) {
      this.CONSUME3(IdentTok);
      let right: readonly Expr[] | FieldRef;
      if (isPunct(this.LA(1), "LParen")) {
        this.CONSUME(LParenTok);
        const items: Expr[] = [];
        if (!isPunct(this.LA(1), "RParen")) {
          items.push(this.subTyped<Expr>(this.expr));
          while (isPunct(this.LA(1), "Comma")) {
            this.CONSUME(CommaTok);
            if (isPunct(this.LA(1), "RParen")) break;
            items.push(this.subTyped<Expr>(this.expr));
          }
        }
        this.CONSUME(RParenTok);
        right = items;
      } else {
        const inner = this.subTyped<Expr>(this.concatExpr);
        if (inner.kind !== "field") {
          this.addParseError("elementOf 的右侧必须是字段或字面量元组", this.LA(1));
          right = { kind: "field", path: "", nonNull: false, pos: start };
        } else {
          right = inner;
        }
      }
      return { kind: "elementOf", left, right, pos: start };
    }

    /*
     * 比较符号。
     *
     * 必须按**实际 token 类型**消费 —— `==` 是 EqEq、`>=` 是 Gte……它们
     * 都是独立的 tokenType，不能用 IdentTok 代替。
     */
    const opTok = this.LA(1);
    const op = compareOpOf(opTok.image);
    if (op) {
      const opTokenType = byName(opTok.tokenType.name);
      this.CONSUME(opTokenType as TokenType);
      const right = this.subTyped<Expr>(this.concatExpr);
      return { kind: "compare", op, left, right, pos: start };
    }

    /*
     * 没有运算符：就是普通表达式。
     *
     * `if x`（裸字段当条件）在这里**不报错** —— 它是合法表达式，
     * 是否 bool 由 checker 判。这样模板里 `${if ok}` 也能用。
     */
    return left;
  });

  /* ══════════════ 辅助 ══════════════ */

  /** `a.b.c` → "a.b.c" */
  private parsePath = (): string => this.parsePathWithPos().path;

  private parsePathWithPos = (): { path: string; pos: Pos } => {
    const start = this.CONSUME6(IdentTok);
    let path = start.image;
    while (isPunct(this.LA(1), "Dot") && isPunct(this.LA(2), "Identifier")) {
      this.CONSUME2(DotTok);
      const seg = this.CONSUME7(IdentTok);
      path += `.${seg.image}`;
    }
    return { path, pos: posOf(start) };
  };

  /** `x in (...)` 的右侧：字面量元组，或容器字段 */
  private parseInRight = (): readonly Expr[] | import("./ast.js").FieldRef => {
    if (isPunct(this.LA(1), "LParen")) {
      this.CONSUME(LParenTok);
      const items: Expr[] = [];
      if (!isPunct(this.LA(1), "RParen")) {
        items.push(this.subTyped<Expr>(this.expr));
        while (isPunct(this.LA(1), "Comma")) {
          this.CONSUME(CommaTok);
          if (isPunct(this.LA(1), "RParen")) break;
          items.push(this.subTyped<Expr>(this.expr));
        }
      }
      this.CONSUME(RParenTok);
      return items;
    }
    /* 容器字段 */
    const tok = this.LA(1);
    const p = posOf(tok);
    this.CONSUME8(IdentTok);
    let path = tok.image;
    while (isPunct(this.LA(1), "Dot") && isPunct(this.LA(2), "Identifier")) {
      this.CONSUME3(DotTok);
      const seg = this.CONSUME9(IdentTok);
      path += `.${seg.image}`;
    }
    return { kind: "field", path, nonNull: false, pos: p };
  };

  /**
   * 当前 token 起始的是不是函数调用（`f(...)` / `a.b(...)`）。
   *
   * 从当前标识符开始，跳过 `.ident` 段，看是否遇到 `(`。
   */
  private looksLikeCall(): boolean {
    let i = 1;
    for (;;) {
      /* LA(i) 是标识符，LA(i+1) 应该是 `.` 或 `(` */
      if (isPunct(this.LA(i + 1), "LParen")) return isPunct(this.LA(i), "Identifier");
      if (isPunct(this.LA(i + 1), "Dot") && isPunct(this.LA(i + 2), "Identifier")) {
        i += 2;
        continue;
      }
      return false;
    }
  }

  /**
   * 记录一个语义层的语法错误（不 throw）。
   *
   * chevrotain 的 `errors` 数组是公开的，直接 push 即可 —— 这样
   * 自定义校验（如 fail 的模式）能与框架产生的错误一起汇总。
   */
  private addParseError(message: string, token: FlowToken): void {
    this.semanticErrors.push({
      line: token.startLine ?? 1,
      column: token.startColumn ?? 1,
      message,
    });
  }

  private consumeSemicolon = (): void => {
    if (isPunct(this.LA(1), "Semicolon")) this.CONSUME(SemicolonTok);
  };

  private isAtEnd = (): boolean => this.LA(1).tokenType.name === "EOF";
}

/* ══════════════ token 常量（chevrotain 需要 token 类型而不是名字） ══════════════ */

/*
 * chevrotain 的 CONSUME 要传 tokenType 对象。因为 lexer 里 token 是
 * 局部变量导出的，这里按名字查一次即可。
 */
const byName = (name: string) => allTokens.find((t) => (t as { name: string }).name === name)!;

const IdentTok = byName("Identifier");
const AssignTok = byName("Assign");
const SemicolonTok = byName("Semicolon");
const LBraceTok = byName("LBrace");
const RBraceTok = byName("RBrace");
const LParenTok = byName("LParen");
const RParenTok = byName("RParen");
const LBracketTok = byName("LBracket");
const RBracketTok = byName("RBracket");
const CommaTok = byName("Comma");
const ColonTok = byName("Colon");
const DotTok = byName("Dot");
const BangTok = byName("Bang");
const PlusTok = byName("Plus");
const MinusTok = byName("Minus");
const StarTok = byName("Star");
const SlashTok = byName("Slash");
const StarStarTok = byName("StarStar");
const LtGtTok = byName("LtGt");
const PlusPlusTok = byName("PlusPlus");
const SlashSlashTok = byName("SlashSlash");
const PercentTok = byName("Percent");
const QuestionTok = byName("Question");
const OrOrTok = byName("OrOr");
const AndAndTok = byName("AndAnd");
const StringLiteralTok = byName("StringLiteral");
const NumberLiteralTok = byName("NumberLiteral");
const TemplateLiteralTok = byName("TemplateLiteral");
const TripleTemplateTok = byName("TripleTemplate");
const ArrowTok = byName("Arrow");

/* ══════════════ 辅助函数 ══════════════ */

/** 比较符的 token 名 → 引擎算子名。 */
function compareOpOf(image: string): "eq" | "ne" | "gt" | "gte" | "lt" | "lte" | null {
  switch (image) {
    case "==": return "eq";
    case "!=": return "ne";
    case ">": return "gt";
    case ">=": return "gte";
    case "<": return "lt";
    case "<=": return "lte";
    default: return null;
  }
}

/** 去掉字符串字面量的引号并解转义。 */
function unescapeString(raw: string): string {
  const body = raw.slice(1, -1);
  return body.replace(/\\(.)/g, (_, c: string) => {
    switch (c) {
      case "n": return "\n";
      case "t": return "\t";
      case "r": return "\r";
      case "\\": return "\\";
      case '"': return '"';
      case "`": return "`";
      default: return c;
    }
  });
}

/** 从 fail 消息里抽出 `{field}` 插值。 */
function extractInterpolations(msg: string): string[] {
  const out: string[] = [];
  for (const m of msg.matchAll(/\{([^}]+)\}/g)) {
    const f = m[1]?.trim();
    if (f) out.push(f);
  }
  return out;
}

/* ══════════════ 对外入口 ══════════════ */

/**
 * 解析一段表达式代码（模板 `${...}` 里的单个表达式）。
 *
 * 复用 `parserInstance.expressionOnly` —— 所以模板插值与 `.flow` 语句
 * 里的表达式**完全同一套语法**：`func(a)`、`a > b`、`x elementOf xs`。
 */
export function parseExprCode(code: string): Result<Expr | CondExpr, Failure> {
  const lex = tokenizeCached(code);
  if (lex.isErr()) return err(lex.error);

  parserInstance.input = lex.value as IToken[];
  const expr = parserInstance.expressionOnly();
  const errors: ParseError[] = parserInstance.errors.map((e) => ({
    line: e.token?.startLine ?? 1,
    column: e.token?.startColumn ?? 1,
    message: e.message,
  }));
  parserInstance.errors = [];

  if (errors.length > 0) return err(fatal(errors));
  return ok(expr);
}

const parserInstance = new FlowParser();

/**
 * 解析 `.flow` 源码 → AST。
 *
 * 词法错误与语法错误都会返回，不会抛异常 —— 调用方决定怎么展示。
 */
export function parseFlow(source: string): Result<FlowFile, Failure> {
  const lex = tokenizeCached(source);
  if (lex.isErr()) return err(lex.error);

  const errors: ParseError[] = [];

  parserInstance.input = lex.value as IToken[];
  parserInstance.semanticErrors.length = 0;
  const file = parserInstance.flowFile();

  /* 语义层错误（如 fail 的模式写错） */
  errors.push(...parserInstance.semanticErrors);

  /* chevrotain 的语法错误带 token 位置 */
  for (const e of parserInstance.errors) {
    const tok = e.token;
    errors.push({
      line: tok?.startLine ?? 1,
      column: tok?.startColumn ?? 1,
      message: e.message,
    });
  }
  parserInstance.errors = [];

  /*
   * **`prompt_macro` 的迁移提示。**
   *
   * 宏曾经是 `.flow` 的顶层语句（0.0.30）。现在它有自己的文件格式
   * `.prompt-macros`，`.flow` 里不再认识这个关键字 —— 语法层只会报一句
   * 「Expecting Assign but found 'prompt_macro'」，用户不知道该怎么办。
   *
   * 所以这里扫一遍源码：以 `prompt_macro` 开头的行，换成一条明确指路
   * 的错误（含行号）。找不到就不动，保持原有语法错误。
   */
  const macroLines = findPromptMacroLines(source);
  if (macroLines.length > 0) {
    const lines = new Set<number>();
    const replaced = errors.map((e) => {
      if (macroLines.includes(e.line)) {
        lines.add(e.line);
        return {
          ...e,
          message:
            `prompt_macro 已废弃 —— 改用 .promptfn 文件里的 promptfn 定义（带类型）。\n` +
            `  在 <flow名>.promptfn 里写：\n` +
            `    promptfn factLines(facts: input.facts) -> str: '''...'''`,
        };
      }
      return e;
    });
    /* 没有语法错误的行（极少见）也补一条，避免静默通过 */
    for (const ln of macroLines) {
      if (!lines.has(ln)) {
        replaced.push({
          line: ln,
          column: 1,
          message:
            `prompt_macro 已废弃 —— 把函数定义移到 <flow名>.promptfn 文件（带类型）。`,
        });
      }
    }
    errors.splice(0, errors.length, ...replaced);
  }

  if (errors.length > 0) return err(fatal(errors));
  return ok(file);
}

/** 找出以 `prompt_macro` 开头的行号（1-based）。 */
function findPromptMacroLines(source: string): number[] {
  const out: number[] = [];
  const lines = source.split("\n");
  for (let i = 0; i < lines.length; i++) {
    if (/^[ \t]*prompt_macro\b/.test(lines[i]!)) out.push(i + 1);
  }
  return out;
}

/**
 * 解析 `.promptfn` 源码 → promptfn 定义数组。
 *
 * 每个定义以 `promptfn` 关键字开头。文件里可以有多个，**顺序无关**
 * （调用关系由 checker 先收集全部签名再检查函数体）。
 */
export function parsePromptFns(source: string): Result<readonly PromptFnStmt[], Failure> {
  const lex = tokenizeCached(source);
  if (lex.isErr()) return err(lex.error);
  const errors: ParseError[] = [];

  parserInstance.input = lex.value as IToken[];
  parserInstance.semanticErrors.length = 0;
  const fns = parserInstance.promptFnFile();

  errors.push(...parserInstance.semanticErrors);
  for (const e of parserInstance.errors) {
    const tok = e.token;
    errors.push({
      line: tok?.startLine ?? 1,
      column: tok?.startColumn ?? 1,
      message: e.message,
    });
  }
  parserInstance.errors = [];

  if (errors.length > 0) return err(fatal(errors));
  return ok(fns);
}

/* 避免循环导入：这里直接引 lexer 的 tokenize */
import { tokenize as tokenizeCached } from "./lexer.js";

export type { FlowFile, Stmt, Expr, CondExpr, TypeExpr } from "./ast.js";

/**
 * 三引号模板的正文 —— 原样返回，一个字都不改。
 *
 * 模板正文就是所见即所得：写几个换行就输出几个换行。
 * 排版用的换行由作者自己决定是否保留。
 */
function tripleBody(raw: string): string {
  return raw;
}
