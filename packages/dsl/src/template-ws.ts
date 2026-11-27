/**
 * 模板空白处理 —— **照搬 Handlebars 的 standalone 语义**。
 *
 * ## 为什么单独一个模块
 *
 * 这条规则曾经写在解析器内部，靠 `buf` 判断「是否在行首」。`buf` 在块嵌套
 * 时并不可靠（`${endif}${if x}` 紧挨着时 buf 是空的，但源码上不在行首），
 * 于是规则反复出错。
 *
 * 现在改成**解析后的独立后处理**：AST 已经完整，文本节点的值可以就地修改，
 * 判定只看「前后兄弟节点」—— 与 Handlebars 的实现结构完全一致。
 *
 * ## 规则（照搬 Handlebars，一条）
 *
 * 一个块标签**独占一行**时，它那一行不产出任何字符：
 *
 *   - 摘掉标签**前面**的缩进（空格/制表符，不碰换行）
 *   - 吞掉标签**后面**的「缩进 + 一个换行」
 *
 * 开标签与闭标签**规则相同**。所以：
 *
 *   ${if x}
 *   A
 *   ${endif}
 *   B
 *
 * 输出 `A\nB`：`${if}` 行消失（吞掉它后面的换行），`A\n` 保留，
 * `${endif}` 行消失（吞掉它后面的换行）。
 *
 * ## 判定依据
 *
 * 标签所在位置是否「独占一行」，等价于：
 *
 *   ① 标签**前面**的文本以换行结尾（或者是模板开头）
 *   ② 标签**后面**的文本以「可选缩进 + 换行」开头
 *
 * 这两条同时满足才算 standalone。
 */

import type { TplNode, TplIf, TplFor } from "./template-ast.js";

/** 文本节点是否「以换行结尾」（即标签在行首）。 */
function endsWithNewline(s: string): boolean {
  return s === "" || /(?:^|\n)[ \t]*$/.test(s);
}

/** 文本节点是否「以缩进 + 换行开头」（即标签后换行）。 */
function startsWithNewline(s: string): boolean {
  return /^[ \t]*\r?\n/.test(s);
}

/** 摘掉文本**结尾**的缩进（空格/制表符，不碰换行）。 */
function trimEndIndent(s: string): string {
  return s.replace(/[ \t]+$/, "");
}

/** 摘掉文本**开头**的「缩进 + 一个换行」。 */
function trimStartNewline(s: string): string {
  return s.replace(/^[ \t]*\r?\n/, "");
}

/**
 * 原地处理一棵 AST 的 standalone 空白。
 *
 * @param nodes  节点列表（会被就地修改文本值）
 * @param atStart 这段列表是否正好是「模板开头」（第一个节点前面没有内容）
 */
export function applyStandalone(nodes: TplNode[], atStart = true): void {
  for (let i = 0; i < nodes.length; i++) {
    const n = nodes[i]!;

    /* 先递归处理子块 */
    if (n.kind === "if") {
      for (const b of n.branches) applyStandalone(b.body as TplNode[], false);
    } else if (n.kind === "for") {
      applyStandalone(n.body as TplNode[], false);
    }

    if (n.kind !== "if" && n.kind !== "for") continue;

    considerLabel(nodes, i, "open", atStart);
    considerLabel(nodes, i, "close", atStart);
  }

  /*
   * else / else if 的分支边界：
   *
   *   ${else}
   *
   * `else` 也是独占一行的标签，规则同上 —— 摘前面的缩进、吞后面的换行。
   */
  for (const n of nodes) {
    if (n.kind !== "if") continue;
    const branches = n.branches;
    for (let k = 1; k < branches.length; k++) {
      const prev = branches[k - 1]!.body;
      const cur = branches[k]!.body as TplNode[];
      const prevLast = prev[prev.length - 1];
      const curFirst = cur[0];
      if (prevLast?.kind === "text" && endsWithNewline(prevLast.value) && curFirst?.kind === "text" && startsWithNewline(curFirst.value)) {
        (prevLast as { value: string }).value = trimEndIndent(prevLast.value);
        (curFirst as { value: string }).value = trimStartNewline(curFirst.value);
      }
    }
  }
}

/**
 * 处理一个块的 open 或 close 标签。
 *
 * @param side `"open"` 对应 `${if ...}` / `${for ...}`，`"close"` 对应
 *             `${endif}` / `${endfor}`。
 */
function considerLabel(nodes: TplNode[], i: number, side: "open" | "close", atStart: boolean): void {
  const n = nodes[i]!;

  /* 该侧相邻的文本：open 看块体开头，close 看块体结尾 */
  const body = side === "open" ? firstBody(n) : lastBody(n);
  if (!body || body.length === 0) return;
  const edge = side === "open" ? body[0] : body[body.length - 1];
  if (edge?.kind !== "text") return;

  /* 该侧在父列表里的相邻文本 */
  const outer = side === "open" ? nodes[i - 1] : nodes[i + 1];

  /*
   * standalone 判定：
   *   open  —— 父侧（前一个兄弟）以换行结尾，块体开头是「缩进+换行」
   *   close —— 块体结尾以换行结尾，父侧（后一个兄弟）是「缩进+换行」
   */
  const outerIsLineEnd =
    outer === undefined ? atStart && side === "open" : outer.kind === "text" && endsWithNewline(outer.value);

  const innerIsLineStart =
    edge.kind === "text" && (side === "open" ? startsWithNewline(edge.value) : endsWithNewline(edge.value));

  if (side === "open") {
    /* 开标签：父侧要行尾，块体开头要换行 */
    if (!outerIsLineEnd || !startsWithNewline(edge.value)) return;
    /* 摘父侧缩进 */
    if (outer?.kind === "text") (outer as { value: string }).value = trimEndIndent(outer.value);
    /* 吞块体开头的换行 */
    (edge as { value: string }).value = trimStartNewline(edge.value);
    return;
  }

  /* 闭标签：块体结尾要行尾，父侧要换行 */
  if (!innerIsLineStart) return;
  const next = nodes[i + 1];
  if (next?.kind !== "text" || !startsWithNewline(next.value)) return;
  /* 摘块体结尾缩进 */
  (edge as { value: string }).value = trimEndIndent(edge.value);
  /* 吞父侧的换行 */
  (next as { value: string }).value = trimStartNewline(next.value);
}

function firstBody(n: TplNode): TplNode[] | null {
  if (n.kind === "if") return n.branches[0]!.body as TplNode[];
  if (n.kind === "for") return n.body as TplNode[];
  return null;
}

function lastBody(n: TplNode): TplNode[] | null {
  if (n.kind === "if") return n.branches[n.branches.length - 1]!.body as TplNode[];
  if (n.kind === "for") return n.body as TplNode[];
  return null;
}
