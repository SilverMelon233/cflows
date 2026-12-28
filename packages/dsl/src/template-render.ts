/**
 * 模板的**渲染**与**类型检查**。
 *
 * ## 语法（块标签独立成段，见 template-ast.ts）
 *
 * ```text
 * ${expr}
 * ${if cond} ... ${else if c2} ... ${else} ... ${endif}
 * ${for x in xs} ... ${endfor}
 * ```
 *
 * ## 宏（`helper`）
 *
 * 可复用的模板片段定义在 `.flow` 顶层：
 *
 * ```text
 * helper planLine(plan) '''
 *  - 讲次名称:${plan.name}
 * '''
 * ```
 *
 * 宏是**纯文本替换**：调用 `${planLine(plan)}` 时绑定实参、渲染函数体、
 * 替换到调用处。宏本身没有类型声明，也不进字段表。
 *
 * **但检查 prompt 时会把宏展开** —— 用调用点的实参类型绑定形参后继续
 * 检查函数体，所以 `${plan.nmae}` 这种笔误会在调用点报出来。
 *
 * ## 渲染模型：完全串行
 *
 * 从上到下拼接。`for` 渲染块体 N 次后连接，`if` 二选一。
 */

import type { Pos } from "./ast.js";
import {
  parseTemplate,
  type TplNode,
} from "./template-ast.js";
import { evalCode } from "./eval.js";
import { isScalarType } from "@silvermelon233/cflows-schema";

/** 局部变量环境：`for` 绑定的变量 → 值。 */
export type Env = Readonly<Record<string, unknown>>;

/**
 * 编译期的类型结果。
 *
 * `name` 只用于报错；**传类型本身用 `raw`** —— 用名字字符串传递类型不可靠
 * （`array<{a: str}>` 这种内联结构解析不回来）。
 */
export interface TypeInfo {
  readonly name: string;
  readonly scalar: boolean;
  readonly raw?: unknown;
}

/** 宏定义（模板局部函数）。纯文本替换，无类型。 */
export interface MacroDef {
  readonly name: string;
  readonly params: readonly string[];
  readonly body: string;
  /**
   * 表达式体 promptfn：body 为空字符串时，改按这个表达式求值。
   * （模板体 promptfn 用 `body`；表达式体用 `exprBody`。）
   */
  readonly exprBody?: string;
}

export interface TemplateDeps {
  /** 编译期：求一段代码的类型；推不出返回 null。 */
  readonly typeOf: (code: string, env: Readonly<Record<string, TypeInfo>>) => TypeInfo | null;
  /** 运行期：求一段代码的值。 */
  readonly evalExpr: (code: string, env: Env) => unknown;
  /**
   * 编译期：条件语义检查 —— 与 `.flow` 的 `if` 语句共用 `engine/cond-check.ts`。
   *
   * 不提供时跳过。
   */
  readonly checkCond?: (code: string, env: Readonly<Record<string, TypeInfo>>) => readonly {
    readonly message: string;
    readonly hint?: string;
    readonly code?: import("./i18n.js").ErrorCode;
    readonly params?: Readonly<Record<string, string | number>>;
  }[];
  /** 宏表（`.flow` 顶层 `helper` 定义）。 */
  readonly macros?: ReadonlyMap<string, MacroDef>;
}

/* ══════════════ 类型检查 ══════════════ */

export interface TemplateIssue {
  readonly line: number;
  readonly column: number;
  /** 来自哪个文件（多文件包；单文件为 undefined）。 */
  readonly file?: string | null;
  readonly message: string;
  readonly hint?: string;
  readonly code?: import("./i18n.js").ErrorCode;
  readonly params?: Readonly<Record<string, string | number>>;
}

/**
 * 检查模板。
 *
 * 宏调用会被**展开**：用实参类型绑定形参，然后检查函数体 ——
 * 这样宏体里的字段笔误能在调用点被发现。
 */
export function checkTemplate(
  nodes: readonly TplNode[],
  deps: TemplateDeps,
  startPos: Pos = { line: 1, column: 1 },
): TemplateIssue[] {
  const issues: TemplateIssue[] = [];

  const abs = (p: Pos): { line: number; column: number; file?: string | null } => ({
    line: startPos.line + p.line - 1,
    column: p.column,
    ...(startPos.file !== undefined ? { file: startPos.file } : {}),
  });

  /** 防递归：宏直接或间接调用自己。 */
  const expanding = new Set<string>();

  const walk = (list: readonly TplNode[], env: Readonly<Record<string, TypeInfo>>): void => {
    for (const n of list) {
      switch (n.kind) {
        case "text":
          continue;

        case "interp": {
          const call = asCall(n.code);
          const macro = call ? deps.macros?.get(call.name) : undefined;

          if (call && macro) {
            /* ── 宏：展开检查 ── */
            if (expanding.has(macro.name)) {
              issues.push({ ...abs(n.pos), message: `宏 ${macro.name} 递归调用自己`, code: "macro-recursive", params: { name: macro.name } });
              continue;
            }

            /* 实参类型 → 绑定到形参 */
            const argTypes: Record<string, TypeInfo> = {};
            macro.params.forEach((param, k) => {
              const src = call.args[k];
              if (src === undefined) return;
              const t = deps.typeOf(src, env);
              if (t) argTypes[param] = t;
            });

            if (macro.exprBody !== undefined) {
              /* 表达式体：当插值查类型（形参已绑定 argTypes） */
              const r = deps.typeOf(macro.exprBody, { ...env, ...argTypes });
              if (!r) {
                issues.push({ ...abs(n.pos), message: `promptfn ${macro.name} 的表达式体无法解析`, code: "macro-expr-unparsable", params: { name: macro.name } });
              }
              continue;
            }
            const parsed = parseTemplate(macro.body, n.pos);
            if (!parsed.ast) {
              issues.push({ ...abs(n.pos), message: `宏 ${macro.name} 的函数体解析失败`, code: "macro-body-parse-failed", params: { name: macro.name } });
              continue;
            }
            expanding.add(macro.name);
            walk(parsed.ast.nodes, { ...env, ...argTypes });
            expanding.delete(macro.name);
            continue;
          }

          const r = deps.typeOf(n.code, env);
          if (!r) {
            issues.push({ ...abs(n.pos), message: `插值里的表达式无法解析：${n.code}`, code: "template-expr-unparsable", params: { code: n.code } });
            continue;
          }
          if (!r.scalar) {
            issues.push({
              ...abs(n.pos),
              message: `插值不能是 ${r.name}（会渲染成 [object Object]）`,
              hint: "用 for 展开，或用 helper 转成字符串。",
              code: "template-nonscalar",
              params: { kind: r.name },
            });
          }
          continue;
        }

        case "for": {
          const iter = deps.typeOf(n.iterable, env);
          if (!iter) {
            issues.push({ ...abs(n.pos), message: `for 的容器无法解析：${n.iterable}`, code: "template-for-unparsable", params: { code: n.iterable } });
            continue;
          }
          if (!iter.name.startsWith("array<")) {
            issues.push({ ...abs(n.pos), message: `for 只能遍历数组或 map，实际是 ${iter.name}`, code: "template-for-not-array", params: { kind: iter.name } });
            continue;
          }
          const elem = elemTypeOf(iter);
          walk(n.body, {
            ...env,
            [n.itemVar]: {
              name: elem ? readName(elem) : "unknown",
              scalar: elem ? isScalarFieldType(elem) : false,
              ...(elem ? { raw: elem } : {}),
            },
            ...(n.indexVar ? { [n.indexVar]: { name: "int", scalar: true } } : {}),
          });
          continue;
        }

        case "if": {
          for (const b of n.branches) {
            if (b.cond) {
              /*
               * ## 条件检查只有一条路
               *
               * 早先这里先用 `typeOf` 判 `r.name !== "bool"`，再由
               * `checkCond` 做细节检查 —— 两条判定重复，而且 `typeOf`
               * 返回的是「可读类型名」（裸字段给的是 `field` 而不是
               * `bool`），于是 `if input.blocked` 被误报。
               *
               * 现在**只调 `checkCond`**：它内部走 `checkCondExpr`，
               * 对 `Expr` 直接判类型与语义，没有任何跳过分支。
               * bool 判定（含裸字段）也在那里做。
               */
              const r = deps.typeOf(b.cond, env);

              /*
               * `typeOf` 返回 null 仍要报「无法解析」：那说明字段名写错了
               * 或者表达式根本解析不出来，是**确定的问题**，不能静默。
               */
              if (!r && !deps.checkCond) {
                issues.push({ ...abs(b.pos), message: `if 的条件无法解析：${b.cond}`, code: "template-cond-unparsable", params: { code: b.cond } });
              }

              if (deps.checkCond) {
                for (const ci of deps.checkCond(b.cond, env)) {
                  issues.push({ ...abs(b.pos), message: ci.message, ...(ci.hint ? { hint: ci.hint } : {}), ...(ci.code ? { code: ci.code } : {}), ...(ci.params ? { params: ci.params } : {}) });
                }
              }
            }
            walk(b.body, env);
          }
          continue;
        }
      }
    }
  };

  walk(nodes, {});
  return issues;
}

function elemTypeOf(info: TypeInfo): unknown {
  const raw = info.raw as { kind?: string; items?: unknown; values?: unknown } | undefined;
  if (!raw) return null;
  if (raw.kind === "array") return raw.items ?? null;
  return null;
}

function readName(t: unknown): string {
  const o = t as { kind?: string } | undefined;
  return o?.kind ?? "unknown";
}

function isScalarFieldType(t: unknown): boolean {
  const k = (t as { kind?: string } | undefined)?.kind;
  return k !== undefined && isScalarType(k);
}

/* ══════════════ 渲染 ══════════════ */

/** 渲染模板。 */
export function renderTemplate(
  nodes: readonly TplNode[],
  deps: TemplateDeps,
  env: Env = {},
): string {
  /** 防递归：宏调用自己。 */
  const expanding = new Set<string>();

  const walk = (list: readonly TplNode[], scope: Env): string => {
    let out = "";
    for (const n of list) out += renderNode(n, scope);
    return out;
  };

  const renderNode = (n: TplNode, scope: Env): string => {
    switch (n.kind) {
      case "text":
        return n.value;

      case "interp": {
        const call = asCall(n.code);
        const macro = call ? deps.macros?.get(call.name) : undefined;

        if (call && macro) {
          if (expanding.has(macro.name)) return "";
          const bound: Record<string, unknown> = { ...scope };
          macro.params.forEach((param, k) => {
            const src = call.args[k];
            bound[param] = src === undefined ? undefined : deps.evalExpr(src, scope);
          });
          if (macro.exprBody !== undefined) {
            const v = deps.evalExpr(macro.exprBody, bound);
            return v === undefined || v === null ? "" : String(v);
          }
          const parsed = parseTemplate(macro.body);
          if (!parsed.ast) return "";
          expanding.add(macro.name);
          const text = walk(parsed.ast.nodes, bound);
          expanding.delete(macro.name);
          return text;
        }

        const v = deps.evalExpr(n.code, scope);
        return v === undefined || v === null ? "" : String(v);
      }

      case "for": {
        const container = deps.evalExpr(n.iterable, scope);
        const items: [unknown, unknown][] = Array.isArray(container)
          ? container.map((v, i) => [i, v])
          : container && typeof container === "object"
            ? Object.entries(container)
            : [];
        const isArray = Array.isArray(container);
        return items
          .map(([k, v]) =>
            walk(n.body, {
              ...scope,
              [n.itemVar]: v,
              /*
               * `for i, x in xs` 的 `i`：
               *
               *   数组 → **1-based 序号**（1, 2, 3…）
               *   map  → 键
               *
               * 选 1-based 是因为模板里的下标几乎总是用来写「第 N 个」，
               * 0-based 会迫使作者到处写 `inc(i)`。
               */
              ...(n.indexVar
                ? { [n.indexVar]: isArray ? Number(k) + 1 : String(k) }
                : {}),
            }),
          )
          .join("");
      }

      case "if": {
        const hit = n.branches.find((b) => b.cond === undefined || deps.evalExpr(b.cond, scope) === true);
        return hit ? walk(hit.body, scope) : "";
      }
    }
  };

  return walk(nodes, env);
}

/** 渲染一整段模板正文（运行期唯一入口）。 */
export function renderTemplateSource(
  body: string,
  read: (path: string) => unknown,
  opts: { readonly macros?: ReadonlyMap<string, MacroDef> } = {},
  startPos: Pos = { line: 1, column: 1 },
): string {
  const parsed = parseTemplate(body, startPos);
  if (!parsed.ast) return "";

  return renderTemplate(
    parsed.ast.nodes,
    {
      typeOf: () => null,
      evalExpr: (code, env) => evalCode(code, env, read),
      macros: opts.macros,
    },
    {},
  );
}

/* ══════════════ 调用识别 ══════════════ */

/** 识别 `name(a, b)` 形式的调用；不是调用返回 null。 */
export function asCall(src: string): { name: string; args: string[] } | null {
  const m = /^([A-Za-z_]\w*)\s*\(([\s\S]*)\)$/.exec(src.trim());
  if (!m) return null;

  const raw = m[2]!.trim();
  if (raw === "") return { name: m[1]!, args: [] };

  const args: string[] = [];
  let depth = 0;
  let cur = "";
  let quote: string | null = null;
  for (const ch of raw) {
    if (quote) {
      cur += ch;
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === '"' || ch === "'") { quote = ch; cur += ch; continue; }
    if (ch === "(" || ch === "[") depth++;
    if (ch === ")" || ch === "]") depth--;
    if (ch === "," && depth === 0) { args.push(cur.trim()); cur = ""; continue; }
    cur += ch;
  }
  if (cur.trim() !== "") args.push(cur.trim());
  return { name: m[1]!, args };
}

export type { TplNode, TplInterp, TplIf, TplFor } from "./template-ast.js";
