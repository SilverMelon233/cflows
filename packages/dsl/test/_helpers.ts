/**
 * 测试辅助：**直接 re-export 生产函数**（Result 形态），不再摊平。
 *
 * ## 设计变更
 *
 * 早先这里把 `Result<_, Failure>` 摊平成旧形态 `{ file, errors }`，方便
 * 旧断言。但摊平壳与生产 Result **两套形态并存**，新测试容易误用
 * （`.isOk()` 报"不是函数"）。现在统一：
 *
 *   - 生产函数原样 re-export（`parseFlow`/`checkFlow`/… 都是 Result）
 *   - 另给**语义化便捷函数**（内部处理 Result），表达「我只要产物 / 我只要错误」
 *     这类常见意图，避免每处手写 ok/err 判断。
 *
 * 测试写法二选一：
 *   Result 风格：`const r = parseFlow(src); r.isOk() ? r.value : r.error.diagnostics`
 *   便捷风格：  `parseOk(src)` / `parseErrs(src)`
 */

import {
  parseFlow as _parseFlow,
  parseExprCode as _parseExprCode,
  parsePromptFns as _parsePromptFns,
} from "../src/parser.ts";
import { checkFlow as _checkFlow, checkPromptFns as _checkPromptFns } from "../src/checker.ts";
import { lowerFlow as _lowerFlow } from "../src/lower.ts";
import { assemblePackage as _assemblePackage } from "../src/package.ts";
import type { Failure } from "../src/failure.ts";
import type { FlowFile, Expr, CondExpr, PromptFnStmt } from "../src/ast.ts";
import type { CheckResult } from "../src/checker.ts";
import type { LowerResult } from "../src/lower.ts";
import type { AssembleResult } from "../src/package.ts";

/* ── 原样导出生产函数（Result 形态） ── */
export {
  _parseFlow as parseFlow,
  _parseExprCode as parseExprCode,
  _parsePromptFns as parsePromptFns,
  _checkFlow as checkFlow,
  _checkPromptFns as checkPromptFns,
  _lowerFlow as lowerFlow,
  _assemblePackage as assemblePackage,
};

/** 收集一次失败的诊断消息（fatal / recoverable 都有 diagnostics）。 */
function messages(f: Failure<unknown>): string[] {
  return f.diagnostics.map((d) => d.message);
}

/* ── 便捷：我只要「错误消息列表」（空数组 = 通过） ── */

export function parseErrs(src: string): string[] {
  const r = _parseFlow(src);
  return r.isOk() ? [] : messages(r.error);
}
export function exprErrs(code: string): string[] {
  const r = _parseExprCode(code);
  return r.isOk() ? [] : messages(r.error);
}
export function promptFnErrs(src: string): string[] {
  const r = _parsePromptFns(src);
  return r.isOk() ? [] : messages(r.error);
}
export function checkErrs(...args: Parameters<typeof _checkFlow>): string[] {
  const r = _checkFlow(...args);
  return r.isOk() ? [] : messages(r.error);
}
export function lowerErrs(...args: Parameters<typeof _lowerFlow>): string[] {
  const r = _lowerFlow(...args);
  return r.isOk() ? [] : messages(r.error);
}
export function assembleErrs(pkg: Parameters<typeof _assemblePackage>[0]): string[] {
  const r = _assemblePackage(pkg);
  return r.isOk() ? [] : messages(r.error);
}
/** 装配结果：成功取 value，recoverable 取 partial，fatal 取空。 */
export function assembleOk(pkg: Parameters<typeof _assemblePackage>[0]): AssembleResult {
  const r = _assemblePackage(pkg);
  if (r.isOk()) return r.value;
  return r.error.severity === "recoverable"
    ? r.error.partial
    : { source: "", origins: [], macros: [], promptFns: [], errors: r.error.diagnostics as AssembleResult["errors"] };
}

/* ── 便捷：我只要「产物」（成功取 value，失败取 partial 或 fallback） ── */

/** 解析成功 → FlowFile；失败 → null。 */
export function parseOk(src: string): FlowFile | null {
  const r = _parseFlow(src);
  return r.isOk() ? r.value : null;
}
/** 解析成功 → Expr；失败 → null。 */
export function exprOk(code: string): Expr | CondExpr | null {
  const r = _parseExprCode(code);
  return r.isOk() ? r.value : null;
}
/** 解析成功 → 函数定义；失败 → 空数组。 */
export function promptFnsOk(src: string): readonly PromptFnStmt[] {
  const r = _parsePromptFns(src);
  return r.isOk() ? r.value : [];
}

const EMPTY_CHECK: CheckResult = { types: new Map(), producedBy: new Map(), errors: [] };
/** 检查结果：成功取 value，recoverable 取 partial（有错仍可出图），fatal 取空。 */
export function checkResult(...args: Parameters<typeof _checkFlow>): CheckResult {
  const r = _checkFlow(...args);
  if (r.isOk()) return r.value;
  return r.error.severity === "recoverable" ? r.error.partial : EMPTY_CHECK;
}

const EMPTY_LOWER = { flow: null, macros: new Map(), errors: [] } as unknown as LowerResult;
/** 降级结果：成功取 value，recoverable 取 partial，fatal 取空。 */
export function lowerResult(...args: Parameters<typeof _lowerFlow>): LowerResult {
  const r = _lowerFlow(...args);
  if (r.isOk()) return r.value;
  return r.error.severity === "recoverable" ? r.error.partial : EMPTY_LOWER;
}
