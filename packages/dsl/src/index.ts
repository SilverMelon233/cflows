/**
 * `@silvermelon233/cflows-dsl`
 *
 * `.flow` 语言：词法、语法、类型检查、降级，以及模板语言。
 *
 * ## 导出规则
 *
 *   - **叶模块**（单一职责、无同名冲突）用 `export *`，减少样板；
 *   - **对外契约类型/入口**（parseFlow/checkFlow/lowerFlow/PatchOp…）用具名导出，
 *     让人一眼看清公共面；
 *   - **绝不 `export *` 依赖包**（会把对方的符号凭空并入本包 API，见 engine 的
 *     store.ts 历史教训）。
 *
 * ## 典型用法
 *
 * ```ts
 * import { parseFlow, checkFlow, lowerFlow } from "@silvermelon233/cflows-dsl";
 *
 * const parsed = parseFlow(source);
 * const checked = checkFlow(parsed.file!, contract, "input");
 * const lowered = lowerFlow(parsed.file!, { name: "my_flow", checked });
 * ```
 */
/*
 * 保留名（内建函数名）的登记发生在 `template-check.ts` 的模块加载时 ——
 * 那里是最需要「内建优先」认知的模块，且不依赖 index 被 import。
 */

export * from "./ast.js";
export { tokenize, isKw, isPunct, isName, type FlowToken } from "./lexer.js";
export { parseFlow, parseExprCode, parsePromptFns, type ParseError } from "./parser.js";
export { astToGraph, type AstNode, type AstGraph } from "./ast-graph.js";
export { stmtIO, producerOf, type StmtIO } from "./stmt-io.js";
export {
  assemblePackage,
  parsePackage,
  MACROS_EXT,
  PROMPTFNS_EXT,
  type AssembleError,
  type AssembleResult,
  type PackageParseResult,
  type FlowPackage,
  type PackageFile,
} from "./package.js";
export { stampOrigins } from "./stamp-origins.js";
export { findInlineText, type InlineTextIssue } from "./inline-text.js";
export {
  promptSegments,
  type PromptSegment,
  type InterpKind,
  type MacroInfo,
  type TypeText,
} from "./prompt-segments.js";
export { checkFlow, checkPromptFns, type CheckResult, type CheckError } from "./checker.js";
export { compilePromptFns, type PromptFnCompileResult, type PromptFnsCompileResult } from "./promptfn-compile.js";
export { lowerFlow, type LowerResult, type LowerError, type LowerOptions } from "./lower.js";
export { evalValue, evalCondAst, evalCode } from "./eval.js";
export * from "./template-ast.js";
export * from "./template-render.js";
export * from "./template-refs.js";
export * from "./template-ws.js";
export * from "./preprocess.js";
export * from "./emit.js";
export * from "./template-check.js";

export {
  applyOp,
  structureOf,
  type PatchError,
  type PatchOp,
  type StmtNode,
} from "./flow-patch.js";

export { diffFlows, type DiffKind, type DiffLine, type NodeDiff, type FlowDiff, type FlowLike } from "./flow-diff.js";
export {
  isFlowFile,
  isPromptFile,
  isPromptFnFile,
  isPromptMacrosFile,
  mainFlowPath,
} from "./file-kinds.js";

export {
  fatal,
  recoverable,
  isRecoverable,
  type Failure,
  type FatalFailure,
  type RecoverableFailure,
  type Diagnostic,
} from "./failure.js";

export {
  translateError,
  translateErrors,
  type ErrorCode,
  type ErrorLocale,
  type LocalizableError,
} from "./i18n.js";

export {
  buildCatalog,
  extractPromptFns,
  type CatalogEntry,
  type CatalogField,
  type CatalogScope,
  type PromptFnCatalogInfo,
} from "./catalog.js";
export { ARRAY_FNS, getArrayFn, type ArrayFn } from "./array-fns.js";

export {
  checkFragment,
  type FragmentIssue,
  type FragmentCheckInput,
} from "./fragment-check.js";
