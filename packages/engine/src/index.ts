/**
 * `@silvermelon233/cflows-engine`
 *
 * cflows 的编译与运行时：编译检查、DAG 调度、字段 world、覆盖证明。
 *
 * **不含**：存储、HTTP、LLM SDK、业务函数、场景契约。
 */
export {
  compileFlow,
  describeCompileError,
  softFailure,
  failureKind,
  type FailureKind,
  fatalFailure,
  retryFailure,
  type SoftFailure,
  resolvePath,
  toField,
  type CompileError,
  type CompileIssue,
  type CompiledFlow,
  type FlowDef,
  type NodeDef,
  type NodeFailure,
} from "./compile.js";

export { dispatch, describeDispatchError, type DispatchError } from "./dispatch.js";
export {
  defineFlow,
  runDeclaredFlow,
  describeDeclaredError,
  compileDeclaredFlow,
  type DeclaredFlow,
  type DeclaredOutcome,
  type DeclaredRunError,
} from "./define.js";
export { buildNodes, materialize, deriveInputs, deriveOutputs, type MaterializeContext } from "./materialize.js";
export * from "./nodes.js";
export * from "./world.js";
export type { StoredFlow, StoredNode } from "./store.js";
export * from "./verify.js";
export * from "./to-declared.js";
/* 覆盖证明的四个入口：宿主做发布校验时可能想单独调用 */
export {
  Z3UnavailableError,
  buildQueries,
  verifyCoverage,
  proveMutualExclusion,
  proveExhaustive,
} from "./coverage.js";
export * from "./fn-registry.js";
export {
  defineFunction as defineTypedFunction,
  fnNode,
  checkFnMapping,
  findLooselyTyped,
  type TypedFunction,
  type FnInput,
  type FnOutput,
} from "./fn.js";
export * from "./functions.js";
