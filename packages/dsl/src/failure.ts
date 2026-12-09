/**
 * 统一的**失败类型**（所有 dsl 入口的 `Result` 错误通道都用它）。
 *
 * ## 为什么不是 `Result<T, T>`
 *
 * 早先 `checkFlow` 这类函数返回 `{ types, producedBy, errors }` —— 有错时
 * `types` 仍然可用（「错误不阻断出图」就靠它）。若直接写成 `Result<T, T>`
 * 会让人分不清「成功值」和「失败值」，上游也无从判断能否继续。
 *
 * 所以 `Err` 统一是一个**分类过的** `Failure`：
 *
 *   fatal        无法继续（如语法错误建不出 AST）—— 只能报错
 *   recoverable  有诊断，但随带 `partial` —— 上游可 repair / 尽力渲染
 *
 * 上游用法：
 *
 * ```ts
 * const r = checkFlow(...);
 * if (r.isOk()) use(r.value);
 * else if (isRecoverable(r.error)) use(r.error.partial.types); // 非致命，继续出图
 * else report(r.error.diagnostics);
 * ```
 */

import type { ErrorCode } from "./i18n.js";

/** 单条诊断。字段是 `ParseError` / `CheckError` / `AssembleError` 的超集。 */
export interface Diagnostic {
  readonly line: number;
  /** 列号（可选；部分诊断只有行）。 */
  readonly column?: number;
  readonly message: string;
  /** 修复建议。 */
  readonly hint?: string;
  /** 本地化错误码（有则前端可翻译，无则回退 message）。 */
  readonly code?: ErrorCode;
  readonly params?: Readonly<Record<string, string | number>>;
  /** 出错文件（多文件包才有；单文件为 null/缺省）。 */
  readonly file?: string | null;
}

/** 致命失败：无法继续，`partial` 不存在。 */
export interface FatalFailure {
  readonly severity: "fatal";
  readonly diagnostics: readonly Diagnostic[];
}

/** 非致命失败：有诊断，但携带可继续使用的 `partial` 产物。 */
export interface RecoverableFailure<T> {
  readonly severity: "recoverable";
  readonly diagnostics: readonly Diagnostic[];
  readonly partial: T;
}

/**
 * 统一失败类型。
 *
 * `Failure`（不带泛型）只允许 fatal —— 用于「没有部分产物」的入口
 * （tokenize / parseFlow / parseExprCode / parsePromptFns）。
 */
export type Failure<T = never> = FatalFailure | RecoverableFailure<T>;

/** 构造致命失败。 */
export function fatal(diagnostics: readonly Diagnostic[]): FatalFailure {
  return { severity: "fatal", diagnostics };
}

/** 构造非致命失败（携带 partial 供上游 repair）。 */
export function recoverable<T>(
  diagnostics: readonly Diagnostic[],
  partial: T,
): RecoverableFailure<T> {
  return { severity: "recoverable", diagnostics, partial };
}

/** `Failure<T>` 是否为非致命（可继续）。 */
export function isRecoverable<T>(
  f: Failure<T>,
): f is RecoverableFailure<T> {
  return f.severity === "recoverable";
}
