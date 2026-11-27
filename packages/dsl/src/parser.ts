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

import { EmbeddedActionsParser } from "chevrotain";

import { allTokens, isKw, isPunct } from "./lexer.js";
import type {
  AssignStmt,
  CondExpr,
  CondOperand,
  Expr,
  FailStmt,
  FlowFile,
  IfStmt,
  InputStmt,
  Pos,
  Stmt,
  TypeExpr,
  HelperStmt,
  ArithExpr,
} from "./ast.js";
import type { FlowToken } from "./lexer.js";

/** 语法错误（含位置与「人话」提示）。 */
export interface ParseError {
  readonly line: number;
  readonly column: number;
  readonly message: string;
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
    super(allTokens as never, {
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
  public expressionOnly = this.RULE("expressionOnly", (): Expr | CondExpr => {
    return this.startsCond()
      ? this.subTyped<CondExpr>(this.condExpr)
      : this.subTyped<Expr>(this.expr);
  });

  /* ══════════════ 文件 ══════════════ */

  public flowFile = this.RULE("flowFile", (): FlowFile => {
    const stmts: Stmt[] = [];
    while (!this.isAtEnd()) {
      /* 允许空语句（多余的 `;`） */
      if (isPunct(this.LA(1), "Semicolon")) {
        this.CONSUME(allTokens.find((t) => t.name === "Semicolon") as never);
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
    if (isKw(this.LA(1), "input") && !isPunct(this.LA(2), "Dot")) {
      return this.subTyped<InputStmt>(this.inputStmt);
    }
    if (isKw(this.LA(1), "helper")) return this.subTyped<HelperStmt>(this.helperStmt);
    if (isKw(this.LA(1), "if")) return this.subTyped<IfStmt>(this.ifStmt);
    if (isKw(this.LA(1), "fail")) return this.subTyped<FailStmt>(this.failStmt);
    return this.subTyped<AssignStmt>(this.assignStmt);
  });

  /**
   * `helper name(a, b) ''' ... '''` —— 模板局部函数定义。
   *
   * ## 为什么是顶层语句
   *
   * 定义是**代码**，不是要渲染的文本。混在 prompt 正文里就得回答
   * 「定义本身占不占一行输出」—— 实测每个定义都会往输出里塞一个空行。
   * 作为顶层语句，它与正文完全分离，**零输出**。
   *
   * ## 为什么块体也用三引号
   *
   * 函数体是**模板片段**（可能含中文、markdown、任意标点），必须以字符串
   * 形式拿到，而不是逐个 token 消费。三引号定界符在 lexer 里已经是一条
   * 完整路径（prompt 正文用的就是它），这里直接复用：
   *
   *   helper planLine(plan) '''
   *    - 讲次名称:${plan.name}
   *   ''';
   *
   * 顺便消除了「正文里混着 `{` `}` 要配平」的问题 —— 定界符就是边界。
   */
  private helperStmt = this.RULE("helperStmt", (): HelperStmt => {
    const start = this.CONSUME(IdentTok); /* helper 关键字 */
    const nameTok = this.CONSUME2(IdentTok);
    this.CONSUME(LParenTok);
    const params: string[] = [];
    if (!isPunct(this.LA(1), "RParen")) {
      params.push(this.CONSUME3(IdentTok).image);
      while (isPunct(this.LA(1), "Comma")) {
        this.CONSUME(CommaTok);
        if (isPunct(this.LA(1), "RParen")) break;
        params.push(this.CONSUME3(IdentTok).image);
      }
    }
    this.CONSUME(RParenTok);

    const isTriple = isPunct(this.LA(1), "TripleTemplate");
    const bodyTok = this.CONSUME(isTriple ? TripleTemplateTok : TemplateLiteralTok);
    const body = isTriple
      ? bodyTok.image.slice(3, -3)
      : bodyTok.image.slice(1, -1).replace(/\\([`\\\\])/g, "$1");

    if (isPunct(this.LA(1), "Semicolon")) this.CONSUME(SemicolonTok);

    return { kind: "helper", name: nameTok.image, params, body, pos: posOf(start) };
  });

  /**
   * `input request.history = history;`
   *
   * 右侧可选（省略表示同名）。
   */
  private inputStmt = this.RULE("inputStmt", (): InputStmt => {
    const start = this.CONSUME(IdentTok);
    /* `input` 是关键字，已被 CONSUME1 吃掉；这里校验它确实是 input */
    const field = this.parsePath();
    let bodyPath: string | undefined;
    if (this.LA(1).tokenType.name === "Assign") {
      this.CONSUME(AssignTok);
      bodyPath = this.parsePath();
    }
    this.consumeSemicolon();
    return {
      kind: "input",
      field,
      ...(bodyPath !== undefined ? { bodyPath } : {}),
      pos: posOf(start),
    };
  });

  /**
   * `if cond { ... } else if cond { ... } else { ... }`
   */
  private ifStmt = this.RULE("ifStmt", (): IfStmt => {
    const start = this.CONSUME(IdentTok);
    const branches: IfStmt["branches"][number][] = [];

    /* 第一个分支：if cond { ... } */
    const cond1 = this.subTyped<CondExpr>(this.condExpr);
    const body1 = this.subTyped<Stmt[]>(this.block);
    branches.push({ cond: cond1, body: body1, pos: posOf(start) });

    /* 后续：else if ... / else */
    while (isKw(this.LA(1), "else")) {
      const elseTok = this.CONSUME2(IdentTok);
      if (isKw(this.LA(1), "if")) {
        this.CONSUME3(IdentTok); /* if */
        const c = this.subTyped<CondExpr>(this.condExpr);
        const b = this.subTyped<Stmt[]>(this.block);
        branches.push({ cond: c, body: b, pos: posOf(elseTok) });
      } else {
        const b = this.subTyped<Stmt[]>(this.block);
        branches.push({ body: b, pos: posOf(elseTok) });
        break; /* else 之后不能再有分支 */
      }
    }

    return { kind: "if", branches, pos: posOf(start) };
  });

  /** `{ stmt; stmt; }` */
  private block = this.RULE("block", (): Stmt[] => {
    this.CONSUME(LBraceTok);
    const stmts: Stmt[] = [];
    while (!isPunct(this.LA(1), "RBrace") && !this.isAtEnd()) {
      if (isPunct(this.LA(1), "Semicolon")) {
        this.CONSUME(SemicolonTok);
        continue;
      }
      stmts.push(this.subTyped<Stmt>(this.statement));
    }
    this.CONSUME(RBraceTok);
    return stmts;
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
   *   `a, b = expr;`
   *   `a.b.c = expr;`
   *
   * 左侧解析成路径列表；右侧是表达式或条件（`x = a > 0` 这种布尔赋值）。
   */
  private assignStmt = this.RULE("assignStmt", (): AssignStmt => {
    const start = posOf(this.LA(1));
    const targets: { path: string; pos: Pos }[] = [];

    const first = this.parsePathWithPos();
    targets.push(first);

    while (isPunct(this.LA(1), "Comma")) {
      this.CONSUME(CommaTok);
      targets.push(this.parsePathWithPos());
    }

    this.CONSUME(AssignTok);
    const value = this.startsCond()
      ? this.subTyped<CondExpr>(this.condExpr)
      : this.subTyped<Expr>(this.expr);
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
     * `returns=` 的参数是**类型**（`{tags: [str]}`），不是值 —— 走 typeExpr。
     * 其余参数是普通表达式。
     */
    const value =
      nameTok.image === "returns"
        ? (this.subTyped<TypeExpr>(this.typeExpr) as unknown as Expr)
        : this.subTyped<Expr>(this.expr);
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
    const p = posOf(tok);

    /* [T] */
    if (isPunct(tok, "LBracket")) {
      this.CONSUME(LBracketTok);
      const items = this.subTyped<TypeExpr>(this.typeExpr);
      this.CONSUME(RBracketTok);
      return { kind: "array", items, pos: p } as unknown as TypeExpr;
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
      return { kind: "object", fields, pos: p } as unknown as TypeExpr;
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
      return { kind: "enum", values, pos: p } as unknown as TypeExpr;
    }

    if (name === "str" || name === "int" || name === "float" || name === "bool") {
      return { kind: name, pos: p } as unknown as TypeExpr;
    }

    this.addParseError(
      `未知类型 ${name}（可用：str / int / float / bool / enum(...) / [...] / {...}）`,
      nameTok,
    );
    return { kind: "str", pos: p } as unknown as TypeExpr;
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
      let positional = 0;
      const readArg = (): { name: string; value: Expr; pos: Pos } => {
        /* `name =` → 关键字参数 */
        if (isPunct(this.LA(1), "Identifier") && isPunct(this.LA(2), "Assign")) {
          return this.subTyped<{ name: string; value: Expr; pos: Pos }>(this.kwArg);
        }
        /* 否则是位置参数 */
        const at = posOf(this.LA(1));
        const value = this.subTyped<Expr>(this.expr);
        return { name: String(positional++), value, pos: at };
      };

      if (!isPunct(this.LA(1), "RParen")) {
        args.push(readArg());
        while (isPunct(this.LA(1), "Comma")) {
          this.CONSUME(CommaTok);
          if (isPunct(this.LA(1), "RParen")) break;
          args.push(readArg());
        }
      }
      this.CONSUME(RParenTok);

      /* 投影：`.block` */
      let project: string | undefined;
      if (isPunct(this.LA(1), "Dot") && isPunct(this.LA(2), "Identifier")) {
        this.CONSUME2(DotTok);
        const proj = this.CONSUME3(IdentTok);
        project = proj.image;
      }

      /* 非空断言 */
      let nonNull = false;
      if (isPunct(this.LA(1), "Bang")) {
        this.CONSUME(BangTok);
        nonNull = true;
      }

      return { kind: "call", fn: name, args, ...(project ? { project } : {}), nonNull, pos: posOf(start) };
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

  /* ══════════════ 条件 ══════════════ */

  /** `c1 || c2` */
  private condExpr = this.RULE("condExpr", (): CondExpr => {
    const start = posOf(this.LA(1));
    const items: CondExpr[] = [this.subTyped<CondExpr>(this.condAnd)];
    while (isPunct(this.LA(1), "OrOr")) {
      this.CONSUME(OrOrTok);
      items.push(this.subTyped<CondExpr>(this.condAnd));
    }
    return items.length === 1 ? items[0]! : { kind: "or", items, pos: start };
  });

  /** `c1 && c2` */
  private condAnd = this.RULE("condAnd", (): CondExpr => {
    const start = posOf(this.LA(1));
    const items: CondExpr[] = [this.subTyped<CondExpr>(this.condNot)];
    while (isPunct(this.LA(1), "AndAnd")) {
      this.CONSUME(AndAndTok);
      items.push(this.subTyped<CondExpr>(this.condNot));
    }
    return items.length === 1 ? items[0]! : { kind: "and", items, pos: start };
  });

  /** `!c` */
  private condNot = this.RULE("condNot", (): CondExpr => {
    const start = posOf(this.LA(1));
    if (isPunct(this.LA(1), "Bang")) {
      this.CONSUME(BangTok);
      return { kind: "not", inner: this.subTyped<CondExpr>(this.condNot), pos: start };
    }
    if (isPunct(this.LA(1), "LParen")) {
      this.CONSUME(LParenTok);
      const inner = this.subTyped<CondExpr>(this.condExpr);
      this.CONSUME(RParenTok);
      return inner;
    }
    return this.subTyped<CondExpr>(this.comparison);
  });

  /**
   * `a op b` / `x in (...)` / `c contains x` / `true` / `false`
   */
  private comparison = this.RULE("comparison", (): CondExpr => {
    const start = posOf(this.LA(1));

    /* 布尔字面量作为条件 */
    if (isKw(this.LA(1), "true")) {
      this.CONSUME(IdentTok);
      return { kind: "bool", value: true, pos: start };
    }
    if (isKw(this.LA(1), "false")) {
      this.CONSUME2(IdentTok);
      return { kind: "bool", value: false, pos: start };
    }

    const left = this.subTyped<CondOperand>(this.condOperand);

    /*
     * `x elementOf container` / `x subsetOf allowed`
     *
     * 表面语法是数学写法（元素在左）；lower 时把容器填进 Cond 的 field。
     */
    if (isKw(this.LA(1), "elementOf") || isKw(this.LA(1), "subsetOf")) {
      const opTok = this.CONSUME3(IdentTok);
      const op = opTok.image as "elementOf" | "subsetOf";
      /* 右侧：字面量元组 `(a, b)`，或容器字段 */
      let right: readonly Expr[] | { kind: "field"; path: string; nonNull: boolean; pos: Pos };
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
        const t = this.LA(1);
        const p = posOf(t);
        this.CONSUME4(IdentTok);
        let path = t.image;
        while (isPunct(this.LA(1), "Dot") && isPunct(this.LA(2), "Identifier")) {
          this.CONSUME(DotTok);
          const seg = this.CONSUME5(IdentTok);
          path += `.${seg.image}`;
        }
        right = { kind: "field", path, nonNull: false, pos: p };
      }
      return { kind: op, left, right, pos: start } as unknown as CondExpr;
    }

    /*
     * 比较符号。
     *
     * 必须按**实际 token 类型**消费 —— `==` 是 EqEq、`>=` 是 Gte……它们
     * 都是独立的 tokenType，不能用 IdentTok 代替（那会报
     * 「Expecting Identifier but found '=='」）。
     */
    const opTok = this.LA(1);
    const op = compareOpOf(opTok.image);
    if (op) {
      const opTokenType = byName(opTok.tokenType.name);
      this.CONSUME(opTokenType as never);
      const right = this.subTyped<CondOperand>(this.condOperand);
      return { kind: "compare", op, left, right, pos: start };
    }

    /* 没有运算符：退化成「这个字段为真」—— 引擎不支持，报错更好 */
    return { kind: "compare", op: "eq", left, right: { kind: "literal", value: true, pos: start }, pos: start };
  });

  /** 条件里的操作数：字面量或字段 */
  private condOperand = this.RULE("condOperand", (): CondOperand => {
    const tok = this.LA(1);
    const p = posOf(tok);

    if (isKw(tok, "null")) { this.CONSUME(IdentTok); return { kind: "literal", value: null, pos: p }; }
    if (isKw(tok, "true")) { this.CONSUME2(IdentTok); return { kind: "literal", value: true, pos: p }; }
    if (isKw(tok, "false")) { this.CONSUME3(IdentTok); return { kind: "literal", value: false, pos: p }; }

    if (isPunct(tok, "StringLiteral")) {
      this.CONSUME(StringLiteralTok);
      return { kind: "literal", value: unescapeString(tok.image), pos: p };
    }
    if (isPunct(tok, "NumberLiteral")) {
      this.CONSUME(NumberLiteralTok);
      return { kind: "literal", value: Number(tok.image), pos: p };
    }

    /*
     * 函数 / helper 调用：`len(docs)` / `fmtDateTime(t)`
     *
     * 条件里的左操作数经常是调用结果（`len(docs) > 0`），必须支持。
     */
    /*
     * 函数 / helper 调用：`len(x)` / `kb.search(...)`
     *
     * 判据：标识符（可带点路径）之后紧跟 `(`。
     *
     * **不能只看 LA(2) 是 `.`** —— `input.businessType` 也是这个形状，
     * 但它是字段路径，不是调用。必须向后扫到 `(` 才能确定。
     */
    if (this.looksLikeCall()) {
      const call = this.subTyped<Expr>(this.callOrField);
      return { kind: "call", expr: call, pos: p };
    }

    /* 字段路径 */
    this.CONSUME4(IdentTok);
    let path = tok.image;
    while (isPunct(this.LA(1), "Dot") && isPunct(this.LA(2), "Identifier")) {
      this.CONSUME(DotTok);
      const seg = this.CONSUME5(IdentTok);
      path += `.${seg.image}`;
    }
    let nonNull = false;
    if (isPunct(this.LA(1), "Bang")) {
      this.CONSUME(BangTok);
      nonNull = true;
    }
    return { kind: "field", path, nonNull, pos: p };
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
   * 判断「赋值右侧是条件还是值」。
   *
   * 不能只看第一个 token —— `a == b` 与 `a.b` 都以标识符开头。
   * 所以要**向前扫**到语句边界，看有没有比较符 / elementOf / subsetOf。
   *
   * 扫描在遇到 `;` / `{` / `}` / EOF 时停止。这足以覆盖赋值右侧的形态；
   * 括号内的比较（`f(x == y)`）不算——那不是条件表达式。
   */
  private startsCond(): boolean {
    const first = this.LA(1);
    if (isPunct(first, "Bang")) return true;
    if (isKw(first, "true")) return true;
    if (isKw(first, "false")) return true;

    /* 逐 token 找比较符（括号深度为 0 时才算） */
    let depth = 0;
    for (let i = 1; i <= 32; i++) {
      const tok = this.LA(i);
      const name = tok.tokenType.name;
      if (name === "EOF") return false;
      if (name === "LParen") { depth++; continue; }
      if (name === "RParen") { depth--; continue; }
      if (depth > 0) continue;
      if (
        name === "Semicolon" || name === "LBrace" || name === "RBrace" ||
        name === "Comma" || name === "Assign"
      ) {
        return false;
      }
      if (
        name === "EqEq" || name === "BangEq" || name === "Gt" ||
        name === "Gte" || name === "Lt" || name === "Lte" ||
        name === "AndAnd" || name === "OrOr"
      ) {
        return true;
      }
      if (isKw(tok, "elementOf") || isKw(tok, "subsetOf")) return true;
    }
    return false;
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
export function parseExprCode(code: string): {
  expr: Expr | CondExpr | null;
  errors: readonly ParseError[];
} {
  const { tokens, errors: lexErrors } = tokenizeCached(code);
  if (lexErrors.length > 0) {
    return { expr: null, errors: lexErrors };
  }

  parserInstance.input = tokens as never;
  const expr = parserInstance.expressionOnly();
  const errors: ParseError[] = parserInstance.errors.map((e) => ({
    line: e.token?.startLine ?? 1,
    column: e.token?.startColumn ?? 1,
    message: e.message,
  }));
  parserInstance.errors = [];

  return { expr: errors.length > 0 ? null : (expr as unknown as Expr | CondExpr), errors };
}

const parserInstance = new FlowParser();

/**
 * 解析 `.flow` 源码 → AST。
 *
 * 词法错误与语法错误都会返回，不会抛异常 —— 调用方决定怎么展示。
 */
export function parseFlow(source: string): {
  file: FlowFile | null;
  errors: readonly ParseError[];
} {
  const { tokens, errors: lexErrors } = tokenizeCached(source);

  const errors: ParseError[] = lexErrors.map((e) => ({
    line: e.line,
    column: e.column,
    message: e.message,
  }));

  if (errors.length > 0) return { file: null, errors };

  parserInstance.input = tokens as never;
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

  return { file: errors.length > 0 ? null : (file as unknown as FlowFile), errors };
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
