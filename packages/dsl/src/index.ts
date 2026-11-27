/**
 * `@silvermelon233/cflows-dsl`
 *
 * `.flow` 语言：词法、语法、类型检查、降级，以及模板语言。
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
export * from "./ast.js";
export { tokenize, isKw, isPunct, isName, type FlowToken } from "./lexer.js";
export { parseFlow, parseExprCode, type ParseError } from "./parser.js";
export { checkFlow, type CheckResult, type CheckError } from "./checker.js";
export { lowerFlow, type LowerResult, type LowerError, type LowerOptions } from "./lower.js";
export { evalValue, evalCondAst, evalCode, condAstToStaticCond } from "./eval.js";
export * from "./template-ast.js";
export * from "./template-render.js";
export * from "./template-refs.js";
export * from "./template-ws.js";
