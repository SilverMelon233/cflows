/**
 * `prompt` 模板的解析 —— **块标签独立成段**，不嵌套大括号。
 *
 * ## 语法
 *
 * ```text
 * ${expr}                    插值（输出值）
 *
 * ${if cond}                 条件
 *   正文
 * ${else if cond2}
 *   正文
 * ${else}
 *   正文
 * ${endif}
 *
 * ${for x in xs}             循环（可写 ${for i, x in xs}）
 *   正文
 * ${endfor}
 * ```
 *
 * ## 为什么不用嵌套大括号
 *
 * 早期写法是 `${if c { ... }}`，块的闭合靠「块体 `}` + 插值 `}`」两个
 * 花括号。嵌套一层就要 4 个、再一层 6 个 —— 作者要数括号，极易出错。
 *
 * 现在块的开闭是**独立标签**，块体就是中间的普通文本：作者永远不用数
 * 括号，解析器也只需线性扫描 + 压栈，一次建好完整 AST。
 *
 * ## 文本原样
 *
 * 块体是字面文本：写几个空行就输出几个空行，解析器**不做任何空白裁剪**。
 *
 * ## 模板局部函数不在这里定义
 *
 * 可复用的模板片段（`${planLine(plan)}` 这种）是 **`.flow` 顶层语句**
 * （`helper planLine(plan) { ... }`），不属于模板正文 —— 见 `flow/parser.ts`。
 * 模板里的 `${name(...)}` 调用会在渲染时按名字查全局 helper 表。
 */

import type { Pos } from "./ast.js";
import { applyStandalone } from "./template-ws.js";
import { registerName } from "@silvermelon233/cflows-schema";

/**
 * 模板块关键字 —— 它们是**语言语法**，不是可注册的名字。
 *
 * 登记进全局名空间，防止 `defineHelper("if", …)` / `defineFunction("for", …)`
 * 这类注册：模板解析器会先把它当块标签消费，注册的实现永远不会被调用。
 */
const TEMPLATE_KEYWORDS = ["if", "else", "endif", "for", "endfor"] as const;
for (const kw of TEMPLATE_KEYWORDS) {
  registerName(kw, "template-keyword");
}

/** 模板关键字（供诊断 / 测试）。 */
export const TEMPLATE_BLOCK_KEYWORDS: readonly string[] = TEMPLATE_KEYWORDS;

/* ══════════════ 语法树 ══════════════ */

export type TplNode = TplText | TplInterp | TplIf | TplFor;

export interface TplText {
  readonly kind: "text";
  readonly value: string;
}

export interface TplInterp {
  readonly kind: "interp";
  /** 插值内的源码（不含 `${` 与 `}`）。 */
  readonly code: string;
  readonly pos: Pos;
}

export interface TplIf {
  readonly kind: "if";
  readonly branches: readonly TplBranch[];
  readonly pos: Pos;
}

export interface TplBranch {
  readonly cond?: string;
  readonly body: readonly TplNode[];
  readonly pos: Pos;
}

export interface TplFor {
  readonly kind: "for";
  readonly indexVar?: string;
  readonly itemVar: string;
  readonly iterable: string;
  readonly body: readonly TplNode[];
  readonly pos: Pos;
}

export interface TemplateAst {
  readonly nodes: readonly TplNode[];
}

export interface TemplateParseError {
  readonly line: number;
  readonly column: number;
  readonly message: string;
}

/* ══════════════ 解析 ══════════════ */

const OPEN = "$" + "{";

export function parseTemplate(
  src: string,
  startPos: Pos = { line: 1, column: 1 },
): { ast: TemplateAst | null; errors: readonly TemplateParseError[] } {
  const errors: TemplateParseError[] = [];

  type Frame =
    | { kind: "root"; nodes: TplNode[] }
    | { kind: "if"; node: MutableIf }
    | { kind: "for"; node: MutableFor };

  interface MutableIf {
    kind: "if";
    branches: { cond?: string; body: TplNode[]; pos: Pos }[];
    pos: Pos;
  }
  interface MutableFor {
    kind: "for";
    indexVar?: string;
    itemVar: string;
    iterable: string;
    body: TplNode[];
    pos: Pos;
  }

  const rootFrame: Frame = { kind: "root", nodes: [] };
  const stack: Frame[] = [rootFrame];
  const top = () => stack[stack.length - 1]!;

  const target = (): TplNode[] => {
    const f = top();
    if (f.kind === "root") return f.nodes;
    if (f.kind === "if") return f.node.branches[f.node.branches.length - 1]!.body;
    return f.node.body;
  };

  let line = startPos.line;
  let col = startPos.column;

  const advance = (text: string): void => {
    for (const ch of text) {
      if (ch === "\n") { line++; col = 1; } else col++;
    }
  };

  let buf = "";

  /*
   * ── 块标签独占一行时，整行不输出 ──
   *
   * 这就是 Handlebars 的 standalone 语义，但这里只需要一条规则：
   *
   *   ${if cond}
   *   正文
   *   ${endif}
   *
   * 块标签自己那一行（含缩进与换行）不产生任何输出字符，所以「正文」
   * 就是块体的全部内容 —— 作者在块里写几个空行，就输出几个空行。
   *
   * 判据：标签前面只有空白（或文件开头），且标签后面紧跟一个换行。
   * 不满足时（标签在行中，如 `- ${x}`）就照常输出，不做任何裁剪。
   */
  const flush = (): void => {
    if (buf) {
      target().push({ kind: "text", value: buf });
      buf = "";
    }
  };

  /** 摘掉 buf 结尾的「缩进」（保留它之前的换行）。 */
  const trimTrailingIndent = (): void => {
    buf = buf.replace(/[ \t]*$/, "");
  };

  /** buf 结尾是否在行边界（空 或 以 \n 结尾）。 */
  const atLineStart = (): boolean => buf.length === 0 || buf.endsWith("\n");

  let i = 0;
  while (i < src.length) {
    /* 转义：`\$` 输出字面 `$` */
    if (src[i] === "\\" && src[i + 1] === "$") {
      buf += "$";
      advance("\\$");
      i += 2;
      continue;
    }

    const at = src.indexOf(OPEN, i);
    if (at < 0) {
      buf += src.slice(i);
      advance(src.slice(i));
      break;
    }

    buf += src.slice(i, at);
    advance(src.slice(i, at));

    const atPos: Pos = { line, column: col };

    /* 找配对的 `}`（只在单个表达式内部；跳过字符串与嵌套 {}） */
    const end = scanExpr(src, at + OPEN.length);
    if (end < 0) {
      errors.push({ ...atPos, message: "插值缺少结束的 `}`" });
      return { ast: null, errors };
    }

    const code = src.slice(at + OPEN.length, end).trim();
    advance(src.slice(at, end + 1));
    i = end + 1;

    /*
     * 块标签独占一行时，整行不输出。
     *
     * 判据（两个条件同时满足）：
     *
     *   ① 标签前面只有空白（buf 为空或以换行结尾）
     *   ② 标签后面紧跟「可选空白 + 换行」
     *
     * 满足就把前面的缩进摘掉、后面的换行也吞掉 —— 于是块标签那一行
     * 完全消失，块体内容成为唯一的输出。
     */
    /* ── 开标签 ── */
    const ifOpen = /^if\s+([\s\S]+)$/.exec(code);
    if (ifOpen) {
      flush();
      const node: MutableIf = {
        kind: "if",
        branches: [{ cond: ifOpen[1]!.trim(), body: [], pos: atPos }],
        pos: atPos,
      };
      stack.push({ kind: "if", node });
      continue;
    }

    const forOpen = /^for\s+([A-Za-z_]\w*)\s*(?:,\s*([A-Za-z_]\w*)\s*)?in\s+([\s\S]+)$/.exec(code);
    if (forOpen) {
      flush();
      const [, a, b, iterable] = forOpen;
      const node: MutableFor = b === undefined
        ? { kind: "for", itemVar: a!, iterable: iterable!.trim(), body: [], pos: atPos }
        : { kind: "for", indexVar: a!, itemVar: b, iterable: iterable!.trim(), body: [], pos: atPos };
      stack.push({ kind: "for", node });
      continue;
    }

    /* ── else / else if ── */
    if (code === "else" || /^else\s+if\s+/.test(code)) {
      const f = top();
      if (f.kind !== "if") {
        errors.push({ ...atPos, message: "`${else}` 不在 `${if}` 块内" });
        continue;
      }
      flush();
      const cond = code === "else" ? undefined : code.replace(/^else\s+if\s+/, "").trim();
      f.node.branches.push(cond === undefined ? { body: [], pos: atPos } : { cond, body: [], pos: atPos });
      continue;
    }

    /* ── 闭标签 ── */
    if (code === "endif" || code === "endfor") {
      const want = code === "endif" ? "if" : "for";
      const f = top();
      if (f.kind !== want) {
        errors.push({ ...atPos, message: "多余的 `${" + code + "}`" });
        continue;
      }
      flush();
      stack.pop();
      if (f.kind === "if") target().push(f.node as TplNode);
      else target().push(f.node as TplNode);
      continue;
    }

    /* ── 普通插值 ── */
    flush();
    target().push({ kind: "interp", code, pos: atPos });
  }

  flush();

  if (stack.length > 1) {
    const open = stack.slice(1).map((f) => f.kind).join(" / ");
    errors.push({ line, column: col, message: "未闭合的块：" + open });
    return { ast: null, errors };
  }

  /*
   * 空白处理：块标签独占一行时整行不输出。
   *
   * 放在解析**之后**做 —— AST 已完整，判定只看前后文本节点，
   * 不依赖解析过程中的缓冲状态（那正是之前规则反复出错的原因）。
   */
  applyStandalone(rootFrame.nodes as TplNode[], true);

  return { ast: { nodes: rootFrame.nodes }, errors };
}

/**
 * 从 `${` 之后找配对的 `}`。
 *
 * 只处理**单个表达式内部**的花括号（对象字面量、函数参数），不跨块 ——
 * 块的开闭是独立标签。
 */
function scanExpr(src: string, start: number): number {
  let depth = 0;
  let inStr: string | null = null;
  let i = start;

  while (i < src.length) {
    const ch = src[i]!;

    if (inStr) {
      if (ch === "\\") { i += 2; continue; }
      if (ch === inStr) inStr = null;
      i++;
      continue;
    }
    if (ch === '"' || ch === "'") { inStr = ch; i++; continue; }

    if (ch === "{") { depth++; i++; continue; }
    if (ch === "}") {
      if (depth === 0) return i;
      depth--;
      i++;
      continue;
    }
    i++;
  }
  return -1;
}
