/**
 * **片段级校验** —— 给编辑器做「输入框实时报错」。
 *
 * ## 为什么不复用 `checkFlow`
 *
 * 编辑器里改的是**单个节点的某个字段**（表达式 / 条件 / returns 类型）。
 * 把它塞进整包 `compilePackage` 再筛诊断，既慢又难把错误归到具体输入框。
 * 这里直接对一段片段做类型/语义检查，返回贴着片段位置的诊断。
 *
 * ## 覆盖什么
 *
 *   expr    赋值右侧表达式 —— 解析 + 类型推导（`x + 1` 的 x 不是数值等）
 *   cond    条件 —— 解析 + 条件语义（有序比较只允许数值等 z3 约束）
 *   returns 类型表达式 —— 解析（`{a: str}` 语法对不对）
 *
 * ## 不覆盖什么
 *
 * - **字段是否存在于类型表**：片段检查不重建整包类型表，引用未知字段时
 *   只能靠「推不出类型」放过（宁可漏报不误报）。这由整包 `/validate-source`
 *   兜底。
 * - **z3 覆盖证明**：那是 lower 之后的事，不在编辑器输入期做。
 */

import type { FieldType } from "@silvermelon233/cflows-schema";
import { narrowDerived } from "@silvermelon233/cflows-schema";
import { parseExprCode, parseFlow } from "./parser.js";
import { typeOfAst } from "./expr-type.js";
import { checkCondExpr } from "./cond-semantics.js";
import { unencodableIn } from "./cond-encodable.js";
import type { Expr } from "./ast.js";

/** 一条片段诊断。`line`/`column` 相对片段起始（1-based）。 */
export interface FragmentIssue {
  readonly line: number;
  readonly column: number;
  readonly message: string;
  readonly hint?: string;
}

/** 片段校验的输入。 */
export interface FragmentCheckInput {
  /** 片段种类。 */
  readonly kind: "expr" | "cond" | "returns";
  /** 片段文本。 */
  readonly text: string;
  /**
   * 字段类型查表（`input.x` / 已推导的局部变量…）。
   * 缺省时任何字段都推不出类型 —— 只做纯语法检查。
   */
  readonly fieldType?: (path: string) => FieldType | null;
  /**
   * 条件语境：
   *   cond   严格（`if` 条件，只能数值比较）
   *   value  宽松（通用值位置，允许字符串比较）
   * 缺省 cond。
   */
  readonly context?: "cond" | "value";
}

/** 校验一段片段，返回诊断（空 = 通过）。 */
export function checkFragment(input: FragmentCheckInput): FragmentIssue[] {
  /* returns 只做类型语法检查 */
  if (input.kind === "returns") {
    return checkReturns(input.text);
  }

  const parsed = parseExprCode(input.text);
  if (parsed.isErr()) {
    return parsed.error.diagnostics.map((d) => ({
      line: d.line > 0 ? d.line : 1,
      column: (d.column ?? 1) > 0 ? (d.column ?? 1) : 1,
      message: d.message,
    }));
  }

  const issues: FragmentIssue[] = [];
  const report = (pos: { line: number; column: number }, message: string, hint?: string): void => {
    issues.push({ line: pos.line, column: pos.column, message, ...(hint ? { hint } : {}) });
  };

  const fieldType = input.fieldType ?? (() => null);
  const typeOf = (e: Expr): FieldType | null => {
    const t = typeOfAst(
      e,
      (path) => {
        const ft = fieldType(path);
        return ft ?? null;
      },
      () => null,
      {},
      new Map(),
      (pos, message, hint) => report(pos, message, hint),
    );
    return t ? narrowDerived(t) : null;
  };

  /* 类型推导（收集算术/调用的类型错误） */
  typeOf(parsed.value as Expr);

  if (input.kind === "cond") {
    const ctx = input.context ?? "cond";
    for (const i of checkCondExpr(parsed.value as Expr, { typeOf, context: ctx })) {
      report(i.pos, i.message, i.hint);
    }
    /* 条件必须能落进 z3（只有 if 条件有这条约束） */
    if (ctx === "cond") {
      for (const i of unencodableIn(parsed.value as Expr)) {
        report(i.pos, i.message, i.hint);
      }
    }
  }

  return issues;
}

/** 类型表达式（`{a: str, b: [int]}`）语法检查。 */
function checkReturns(text: string): FragmentIssue[] {
  /*
   * 类型语法没法单独 parse —— 借一条假语句 `x = f(returns=...)` 解出来。
   * 与 flow-patch 的 parseTypeExpr 同法，保证「编辑器里能写」= 「patch 能解」。
   */
  const probe = `x = f(returns=${text});`;
  const r = parseFlow(probe);
  if (r.isOk()) return [];
  return r.error.diagnostics.map((d) => ({
    line: d.line > 0 ? d.line : 1,
    column: (d.column ?? 1) > 0 ? (d.column ?? 1) : 1,
    message: `类型语法错误：${d.message}`,
  }));
}
