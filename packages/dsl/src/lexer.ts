/**
 * `.flow` 语言的词法单元。
 *
 * ## 关键设计：关键字**不在词法层区分**
 *
 * 字段名可能与关键字同名 —— 实测 `genPlanning.type` 里的 `type` 就是
 * 真实字段名（llm 的 outputSchema 里有 `type`）。
 *
 * 如果 lexer 把 `type` 切成 `KwType`，那 `x.type` 就得在 parser 里做
 * 「关键字能否在此处当标识符」的特判，每个关键字都要单独处理一遍。
 *
 * 所以 lexer 只产出 `Identifier`，**parser 按位置判断它是不是关键字**：
 *
 *   type Planning = ...        ← 出现在语句开头，是关键字
 *   planning.type              ← 出现在 `.` 之后，是字段名
 *
 * 代价是 parser 里写 `isKw(tok, "if")` 而不是 `tok.tokenType === KwIf`，
 * 好处是关键字名单可以随时增删而不用改 lexer。
 *
 * ## 为什么手写扫描而不是全靠 chevrotain
 *
 * 反引号模板 `` `...` `` 内部**不再解析**（交给 Handlebars），必须原样吞掉。
 * chevrotain 的 token 用正则表达，可以做到（`/`[^`]*`/`），所以这里直接用
 * chevrotain 的 Lexer，不再自己扫一遍。
 */

import { createToken, Lexer } from "chevrotain";
import { err, ok, type Result } from "neverthrow";
import { fatal, type Failure } from "./failure.js";

const token = (name: string, pattern: RegExp, opts: Record<string, unknown> = {}) =>
  createToken({ name, pattern, ...opts } as never);

/* ── 跳过：空白与注释 ── */
const WhiteSpace = token("WhiteSpace", /[ \t\r\n]+/, { group: Lexer.SKIPPED });
const LineComment = token("LineComment", /#[^\n]*/, { group: Lexer.SKIPPED });
const BlockComment = token("BlockComment", /\/\*[\s\S]*?\*\//, { group: Lexer.SKIPPED });

/*
 * ── 字面量 ──
 *
 * 顺序要紧：三者在 Identifier 之前，否则 `"a"` 会被 Identifier 抢走首字符。
 */
/*
 * 反引号模板 —— **正文就是 Handlebars 语法**，原样交给渲染器。
 *
 * ## 转义规则（与普通字符串不同，见下）
 *
 *   \`    → `        （必须：正文里常有 markdown 代码块）
 *   \\    → \        （必须：否则 `\\` 无法表达）
 *   其他  → 原样保留（**特别是 `\n` 不转成换行**）
 *
 * 为什么其他不转义：模板是「内容」不是「值」。正文里写 `\n` 通常是想让
 * 模型看到 `\n` 这两个字符，而不是换行。真实换行可以直接在反引号里输入
 * （模板天然多行）。
 *
 * 对照：普通字符串 `"..."` 是「值」，`\n` 会转成换行 —— 那里需要表达
 * 换行符本身。
 *
 * ## 为什么正则要写成 `(?:[^`\\]|\\.)`
 *
 * 不能用 /`[^`]*`/ —— 那样遇到 \` 会在转义的反引号处提前结束。
 */
/*
 * 三引号模板。**必须排在单引号字符串之前** —— 否则三引号会被当成空字符串。
 */
const TripleTemplate = token("TripleTemplate", /'''[\s\S]*?'''/);

const TemplateLiteral = token("TemplateLiteral", /`(?:[^`\\]|\\.)*`/);
/*
 * 普通字符串 `"..."` —— **不能跨行**。
 *
 * 序列里出现换行就是词法错误（与 Python / JS 一致）：
 *
 *   - 多行文本用模板 `\`...\``（它天然支持换行）
 *   - 需要换行符本身用 `\n`
 *
 * 不允许跨行的理由：一行字符串写到一半漏了引号，会静默吞掉后面几行，
 * 报错位置离真因很远。限制在单行能让错误立刻暴露。
 */
const StringLiteral = token("StringLiteral", /"(?:[^"\\\n]|\\.)*"/);

/*
 * 数字：支持负号与小数。
 *
 * 负号写在 pattern 里而不是作为一元运算符 —— `.flow` 的算术只出现在
 * 字面量和有序比较里，`-1` 当整体字面量最简单。
 * 注意 `a - 1` 这种「字段减数字」不支持（没有算术语句），所以不会歧义。
 */
const NumberLiteral = token("NumberLiteral", /-?\d+(?:\.\d+)?/);

/* ── 标识符（含所有关键字，见文件头注释） ── */
const Identifier = token("Identifier", /[A-Za-z_][A-Za-z0-9_]*/);

/* ── 多字符标点（必须在单字符之前） ── */
const EqEq = token("EqEq", /==/);
const BangEq = token("BangEq", /!=/);
const Gte = token("Gte", />=/);
const Lte = token("Lte", /<=/);
const AndAnd = token("AndAnd", /&&/);
const OrOr = token("OrOr", /\|\|/);
const Arrow = token("Arrow", /->/);
/* `**` 必须排在 `*` 之前，否则会被切成两个单星号 */
const StarStar = token("StarStar", /\*\*/);
/*
 * `<>` 字符串拼接、`++` 数组拼接。
 *
 * 两者都必须在 `<` / `+` 之前匹配（长 token 优先）。
 */
const LtGt = token("LtGt", /<>/);
const PlusPlus = token("PlusPlus", /\+\+/);
/* `//` 整除：行注释已改用 `#`，所以这里不会冲突 */
const SlashSlash = token("SlashSlash", /\/\//);

/* ── 单字符标点 ── */
const LBrace = token("LBrace", /\{/);
const RBrace = token("RBrace", /\}/);
const LParen = token("LParen", /\(/);
const RParen = token("RParen", /\)/);
const LBracket = token("LBracket", /\[/);
const RBracket = token("RBracket", /\]/);
const Comma = token("Comma", /,/);
const Semicolon = token("Semicolon", /;/);
const Colon = token("Colon", /:/);
const Dot = token("Dot", /\./);
const Question = token("Question", /\?/);
const Bang = token("Bang", /!/);
const Assign = token("Assign", /=/);
const Gt = token("Gt", />/);
const Lt = token("Lt", /</);
const Pipe = token("Pipe", /\|/);
const Plus = token("Plus", /\+/);
const Minus = token("Minus", /-/);
const Star = token("Star", /\*/);
const Slash = token("Slash", /\//);
const Percent = token("Percent", /%/);

export const allTokens = [
  WhiteSpace,
  LineComment,
  BlockComment,

  /* 长的先匹配 */
  EqEq,
  BangEq,
  Gte,
  Lte,
  AndAnd,
  OrOr,
  Arrow,
  StarStar,
  SlashSlash,
  LtGt,
  PlusPlus,

  /* 字面量在标识符之前；三引号在单引号之前 */
  TripleTemplate,
  TemplateLiteral,
  StringLiteral,
  NumberLiteral,

  Identifier,

  LBrace,
  RBrace,
  LParen,
  RParen,
  LBracket,
  RBracket,
  Comma,
  Semicolon,
  Colon,
  Dot,
  Question,
  Bang,
  Assign,
  Gt,
  Lt,
  Pipe,
  Plus,
  Minus,
  Star,
  Slash,
  Percent,
];

export const FlowLexer = new Lexer(allTokens as never, {
  positionTracking: "full",
});

export type FlowToken = ReturnType<typeof FlowLexer.tokenize>["tokens"][number];

/** 词法错误（含位置，供报错用）。 */
export interface LexError {
  readonly line: number;
  readonly column: number;
  readonly message: string;
}

/**
 * 扫描源码 → token 流。
 *
 * 单独导出而不是让 parser 内部调，是为了让「词法错误」与「语法错误」
 * 能分别报告 —— 作者看到「字符串没闭合」比看到「expected }」有用得多。
 */
export function tokenize(source: string): Result<readonly FlowToken[], Failure> {
  const r = FlowLexer.tokenize(source);
  const errors: LexError[] = r.errors.map((e) => ({
    line: e.line ?? 1,
    column: e.column ?? 1,
    message: e.message,
  }));
  if (errors.length > 0) return err(fatal(errors));
  return ok(r.tokens as FlowToken[]);
}

/* ── 关键字判定（parser 用，不是 lexer） ── */

/**
 * `.flow` 的保留字。
 *
 * lexer 把它们都切成 `Identifier`，parser 用 `isKw()` 按位置判断。
 * 这份名单是**唯一的**关键字来源，增删只改这里。
 */
export const KEYWORDS = new Set([
  /* 语句 */
  "if",
  "fail",
  /* 表达式前缀 */
  "prompt",
  /* 字面量 */
  "true",
  "false",
  "null",
  /* 集合算子（逻辑运算用 ! / && / ||，不是关键字） */
  "in",
  "contains",
  /* fail 的两种模式 */
  "critical",
  "retryable",
]);

/*
 * 注意：**逻辑运算不是关键字**。
 *
 * `!` / `&&` / `||` 是标点 token，与 `==` `!=` 同属 C 风格。不提供
 * `not` / `and` / `or` 的字母形式 —— 两套并存会让代码库风格分裂。
 *
 * 注意：**`type` 不是关键字**。
 *
 * 它是真实字段名（`planning.type`）。而且 `.flow` 没有具名类型声明
 * （`type X = {...}`），类型一律内联 —— 所以它没有作为关键字的理由。
 */

/** 这个 token 是不是指定的关键字（按位置判断，见文件头）。 */
export function isKw(tok: FlowToken | undefined, kw: string): boolean {
  return tok?.tokenType.name === "Identifier" && tok.image === kw;
}

/** 这个 token 是不是标识符形态的任意词（含关键字）。 */
export function isIdentLike(tok: FlowToken | undefined): boolean {
  return tok?.tokenType.name === "Identifier";
}

/** 这个 token 是不是指定名字的「非关键字」标识符（字段名、类型名等）。 */
export function isName(tok: FlowToken | undefined, name: string): boolean {
  return tok?.tokenType.name === "Identifier" && tok.image === name;
}

/** 判断是否为某个单字符/多字符标点。 */
export function isPunct(tok: FlowToken | undefined, name: string): boolean {
  return tok?.tokenType.name === name;
}

export {
  WhiteSpace,
  LineComment,
  BlockComment,
  TemplateLiteral,
  StringLiteral,
  NumberLiteral,
  Identifier,
  LBrace,
  RBrace,
  LParen,
  RParen,
  LBracket,
  RBracket,
  Comma,
  Semicolon,
  Colon,
  Dot,
  Question,
  Bang,
  Assign,
  EqEq,
  BangEq,
  Gte,
  Lte,
  Gt,
  Lt,
  AndAnd,
  OrOr,
  Arrow,
  StarStar,
  SlashSlash,
  LtGt,
  PlusPlus,
  Pipe,
};
