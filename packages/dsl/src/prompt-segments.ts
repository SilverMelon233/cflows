/**
 * **把 prompt 正文切成「片段」，给每段标注语义和类型。**
 *
 * ## 为什么需要
 *
 * 编辑器把 prompt 正文展示成一整段纯文本时，读者看不出：
 *
 *   · `${input.scene.name}` 读的是哪个字段、什么类型
 *   · `${factLines(input.facts)}` 是个宏（纯文本替换，不产生节点）
 *   · `${len(xs)}` 是内建函数
 *   · `${item.name}` 是 `for` 循环里的局部变量
 *
 * 所以这里把正文切成 `段`：字面文本原样，插值按语义分类并带上类型。
 * 前端据此渲染成标签 —— 文本照常可读，标签 hover 能看到类型。
 *
 * ## 与 checker 的关系
 *
 * 这里**不做类型推导**，只做「查表」：类型由调用方传进来（checker 的
 * 收敛结果）。这样两边不会各推一套 —— 与 `fieldTypes` 那条规则一致。
 */

import { getBuiltinFn } from "@silvermelon233/cflows-schema";
import { getArrayFn } from "./array-fns.js";

import { getFunction } from "@silvermelon233/cflows-engine/spec";

import { parseTemplate, type TplNode } from "./template-ast.js";

/** 一个插值的语义分类。 */
export type InterpKind = "field" | "function" | "macro" | "local" | "expr";

/** 正文切成的一段。 */
export type PromptSegment =
  | {
      readonly kind: "text";
      readonly text: string;
    }
  | {
      readonly kind: "interp";
      /** 原始源码（`${` 与 `}` 之间的部分）。 */
      readonly code: string;
      /** 完整原文（含 `${` `}`），前端要按它精确回填。 */
      readonly raw: string;
      /** 语义分类。 */
      readonly interp: InterpKind;
      /** 展示名：字段路径 / 函数名 / 宏名 / 表达式本身。 */
      readonly label: string;
      /** 类型文本（推不出时为空串）。 */
      readonly type: string;
      /** 一行摘要（列表里显示）。 */
      readonly hint: string;
      /**
       * 浮窗里的详细说明（多行）。
       *
       * 只读展示用 —— 前端渲染成 tooltip，**不可点击**。
       */
      readonly detail: readonly { readonly label: string; readonly value: string }[];
    }
  | {
      /** 块标签（`if` / `for` / `endif` …）—— 不渲染成标签，原样保留。 */
      readonly kind: "block";
      readonly text: string;
      /** `if` / `else` / `endif` / `for` / `endfor`。 */
      readonly tag: string;
    };

/** 把类型渲染成文本（与端点展示同一套规则）。 */
export type TypeText = (path: string) => string | null;

/** 宏的参数表（来自 `.prompt-macros`）。 */
export interface MacroInfo {
  readonly name: string;
  readonly params: readonly string[];
}

/**
 * 解析一段 prompt 正文。
 *
 * @param body     正文（模板语法）
 * @param typeText 字段类型查询（推不出返回 null）
 * @param macros   可用的宏（`.prompt-macros` 的内容）
 */
export function promptSegments(
  body: string,
  typeText: TypeText,
  macros: readonly MacroInfo[],
): PromptSegment[] {
  const parsed = parseTemplate(body);
  /* 解析失败就整段当文本 —— 编辑器不该因为模板有错就什么都不显示 */
  if (!parsed.ast) return body === "" ? [] : [{ kind: "text", text: body }];

  const out: PromptSegment[] = [];
  const macroByName = new Map(macros.map((m) => [m.name, m]));

  walk(parsed.ast.nodes, new Set(), out, typeText, macroByName);
  return out;
}

/** 递归展开模板节点。`locals` 是 `for` 引入的局部变量名。 */
function walk(
  nodes: readonly TplNode[],
  locals: ReadonlySet<string>,
  out: PromptSegment[],
  typeText: TypeText,
  macros: ReadonlyMap<string, MacroInfo>,
): void {
  for (const n of nodes) {
    switch (n.kind) {
      case "text":
        if (n.value) out.push({ kind: "text", text: n.value });
        continue;

      case "interp":
        out.push(classifyInterp(n.code, locals, typeText, macros));
        continue;

      case "if":
        /*
         * 分支标签原样保留（`${if cond}` / `${else if cond2}` / `${endif}`），
         * 但**条件表达式本身**也值得标注 —— 它可能引用字段。
         *
         * 这里把整个标签当一个 `block`，条件不进标签：模板正文的块结构
         * 是给渲染器看的，标出来反而噪音。条件里的字段在依赖边上已经有了。
         */
        for (const b of n.branches) {
          out.push({
            kind: "block",
            text: b.cond === undefined ? "${else}" : `\${if ${b.cond}}`,
            tag: b.cond === undefined ? "else" : "if",
          });
          walk(b.body, locals, out, typeText, macros);
        }
        out.push({ kind: "block", text: "${endif}", tag: "endif" });
        continue;

      case "for": {
        out.push({ kind: "block", text: `\${for ${n.indexVar ? `${n.indexVar}, ` : ""}${n.itemVar} in ${n.iterable}}`, tag: "for" });
        /* 循环变量在体内是局部名 */
        const inner = new Set(locals);
        inner.add(n.itemVar);
        if (n.indexVar) inner.add(n.indexVar);
        walk(n.body, inner, out, typeText, macros);
        out.push({ kind: "block", text: "${endfor}", tag: "endfor" });
        continue;
      }
    }
  }
}

/** 给一个插值分类。 */
function classifyInterp(
  code: string,
  locals: ReadonlySet<string>,
  typeText: TypeText,
  macros: ReadonlyMap<string, MacroInfo>,
): PromptSegment {
  const src = code.trim();
  const raw = `\${${code}}`;

  /* `name(...)` —— 函数 / 宏 / 内建 */
  const call = /^([A-Za-z_]\w*)\s*\(([\s\S]*)\)$/.exec(src);
  if (call) {
    const name = call[1]!;
    const argText = call[2]!.trim();

    /* 宏：纯文本替换，只在这里有效 */
    const macro = macros.get(name);
    if (macro) {
      return {
        kind: "interp",
        code: src,
        raw,
        interp: "macro",
        label: name,
        type: "text",
        hint: `宏（纯文本替换）· 参数 (${macro.params.join(", ")})`,
        detail: [
          { label: "类别", value: "宏（纯文本替换，不产生节点）" },
          { label: "定义于", value: "<flow>.prompt-macros" },
          { label: "参数", value: macro.params.length > 0 ? macro.params.join(", ") : "（无）" },
        ],
      };
    }

    /* 数组高阶函数（map/filter/sortBy/count/findFirst） */
    if (getArrayFn(name)) {
      return {
        kind: "interp",
        code: src,
        raw,
        interp: "function",
        label: name,
        type: "",
        hint: `数组函数 · ${name}(${argText})`,
        detail: [
          { label: "类别", value: "数组高阶函数（对元素求值，纯变换不产生节点）" },
          { label: "调用", value: `${name}(${argText})` },
        ],
      };
    }

    /* 内建函数（len / join / trim …） */
    const builtin = getBuiltinFn(name);
    if (builtin) {
      return {
        kind: "interp",
        code: src,
        raw,
        interp: "function",
        label: name,
        type: "",
        hint: `内建函数 · ${name}(${argText})`,
        detail: [
          { label: "类别", value: "内建函数（不产生节点，纯求值）" },
          { label: "调用", value: `${name}(${argText})` },
        ],
      };
    }

    /* 注册函数（业务函数，可能出节点） */
    const fn = getFunction(name);
    if (fn.isOk()) {
      const spec = fn.value;
      return {
        kind: "interp",
        code: src,
        raw,
        interp: "function",
        label: name,
        type: "",
        hint: `函数 · 入参 (${Object.keys(spec.inputs).join(", ")})`,
        detail: [
          { label: "类别", value: "注册函数（可能产生节点）" },
          { label: "入参", value: Object.keys(spec.inputs).join(", ") || "（无）" },
          { label: "出参", value: Object.keys(spec.outputs).join(", ") || "（无）" },
        ],
      };
    }

    /* 不认识 —— 当普通表达式 */
    return {
      kind: "interp",
      code: src,
      raw,
      interp: "expr",
      label: src,
      type: "",
      hint: "表达式",
      detail: [{ label: "类别", value: "表达式" }, { label: "源码", value: src }],
    };
  }

  /*
   * 纯标识符：可能是 `for` 的局部变量，也可能是个字段。
   *
   *   局部变量优先 —— `for x in xs` 里 `${x}` 一定是循环变量，
   *   即使外层恰好有个同名字段。
   */
  const ident = /^[A-Za-z_]\w*$/.exec(src);
  if (ident && locals.has(src)) {
    return {
      kind: "interp",
      code: src,
      raw,
      interp: "local",
      label: src,
      type: "",
      hint: "循环变量",
      detail: [
        { label: "类别", value: "循环变量" },
        { label: "来源", value: "所在的 for 循环" },
      ],
    };
  }

  /* 字段路径（`input.scene.name` / `planning.tags` / `xs[0].id`） */
  const path = /^[A-Za-z_]\w*(\.[A-Za-z_]\w*|\[\d+\])*$/.exec(src);
  if (path) {
    const t = typeText(src);
    return {
      kind: "interp",
      code: src,
      raw,
      interp: "field",
      label: src,
      type: t ?? "",
      hint: t ? `字段 · ${t}` : "字段",
      detail: [
        { label: "类别", value: "字段引用" },
        { label: "类型", value: t ?? "（推不出）" },
        { label: "路径", value: src },
      ],
    };
  }

  return {
    kind: "interp",
    code: src,
    raw,
    interp: "expr",
    label: src,
    type: "",
    hint: "表达式",
    detail: [{ label: "类别", value: "表达式" }, { label: "源码", value: src }],
  };
}
