/**
 * 测试专用适配层：把新 `Result<_, Failure>` 入口**摊平回旧形态**
 * （`{ value... , errors }`），让测试断言不必改写。
 *
 * 生产代码用 `Result` + `Failure` 分类（fatal / recoverable）判断能否
 * 继续；测试只关心「有没有错、产物是什么」，所以这里统一摊平。
 */

import { isRecoverable, type Failure, type Diagnostic } from "../src/failure.ts";
import type { FlowFile, Expr, CondExpr } from "../src/ast.ts";
import type { PromptFnStmt } from "../src/ast.ts";
import type { CheckResult } from "../src/checker.ts";
import type { LowerResult } from "../src/lower.ts";
import type { AssembleResult, FlowPackage } from "../src/package.ts";
import {
  parseFlow as _parseFlow,
  parseExprCode as _parseExprCode,
  parsePromptFns as _parsePromptFns,
} from "../src/parser.ts";
import { checkFlow as _checkFlow, checkPromptFns as _checkPromptFns } from "../src/checker.ts";
import { lowerFlow as _lowerFlow } from "../src/lower.ts";
import { assemblePackage as _assemblePackage } from "../src/package.ts";

function diags<T>(f: Failure<T>): readonly Diagnostic[] {
  return f.diagnostics;
}

/** 把 RecoverableFailure.partial 取出来；fatal 时用 fallback。 */
function partialOf<T>(f: Failure<T>, fallback: T): T {
  return isRecoverable(f) ? f.partial : fallback;
}

const EMPTY_CHECK: CheckResult = {
  types: new Map(),
  producedBy: new Map(),
  errors: [],
};

export function parseFlow(source: string): {
  file: FlowFile | null;
  errors: readonly Diagnostic[];
} {
  const r = _parseFlow(source);
  return r.isOk() ? { file: r.value, errors: [] } : { file: null, errors: diags(r.error) };
}

export function parseExprCode(code: string): {
  expr: Expr | CondExpr | null;
  errors: readonly Diagnostic[];
} {
  const r = _parseExprCode(code);
  return r.isOk() ? { expr: r.value, errors: [] } : { expr: null, errors: diags(r.error) };
}

export function parsePromptFns(source: string): {
  fns: readonly PromptFnStmt[];
  errors: readonly Diagnostic[];
} {
  const r = _parsePromptFns(source);
  return r.isOk() ? { fns: r.value, errors: [] } : { fns: [], errors: diags(r.error) };
}

export function checkFlow(
  ...args: Parameters<typeof _checkFlow>
): CheckResult {
  const r = _checkFlow(...args);
  return r.isOk() ? r.value : partialOf(r.error, EMPTY_CHECK);
}

export function checkPromptFns(
  ...args: Parameters<typeof _checkPromptFns>
): CheckResult {
  const r = _checkPromptFns(...args);
  return r.isOk() ? r.value : partialOf(r.error, EMPTY_CHECK);
}

const EMPTY_LOWER = { flow: null, macros: new Map(), errors: [] } as unknown as LowerResult;

export function lowerFlow(
  ...args: Parameters<typeof _lowerFlow>
): LowerResult {
  const r = _lowerFlow(...args);
  return r.isOk() ? r.value : partialOf(r.error, EMPTY_LOWER);
}

const EMPTY_ASSEMBLE: AssembleResult = {
  source: "",
  origins: [],
  macros: [],
  promptFns: [],
  errors: [],
};

export function assemblePackage(pkg: FlowPackage): AssembleResult {
  const r = _assemblePackage(pkg);
  if (r.isOk()) return r.value;
  /* fatal（如缺主文件）没有 partial，但要把诊断当 errors 暴露出来 */
  return isRecoverable(r.error)
    ? r.error.partial
    : { ...EMPTY_ASSEMBLE, errors: r.error.diagnostics as AssembleResult["errors"] };
}
