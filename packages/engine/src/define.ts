import { ResultAsync, err, errAsync, ok, type Result } from "neverthrow";
import type { z } from "zod";

import { compileFlow, describeCompileError, type CompiledFlow, type CompileError } from "./compile.js";
import { dispatch, describeDispatchError, type DispatchError } from "./dispatch.js";
import { bindNodes, type AnyNode, type BindDeps } from "./nodes.js";

export const OUTPUT_PREFIX = "output.";

export interface DeclaredFlow<Ctx = unknown> {
  readonly id: string;
  readonly description?: string;
  readonly seeds: Record<string, z.ZodType>;
  readonly nodes: readonly AnyNode<Ctx>[];
  readonly requiredOutputs?: readonly string[];
  /**
   * 权威字段类型表（来自 `flow.fieldTypes`，lower 时冻结）。
   *
   * 有它时 `compileFlow` 直接用它，不再从节点的 zod outputs 反推 ——
   * 保证「字段是什么类型」全链路只有一份答案。
   */
  readonly fieldTypes?: ReadonlyMap<string, import("@silvermelon233/cflows-schema").FieldType>;
  /**
   * 模板宏（`prompt_macro name(params) ...`）。
   *
   * **纯文本替换**，不产生节点 —— 渲染 prompt 时把这张表交给渲染器，
   * `${name(...)}` 才会展开。
   *
   * 早先 `toDeclared()` 只搬了 `nodes` / `fieldTypes`，把这张表漏掉了：
   * 宏定义存在于 StoredFlow 里，但运行期拿到的是 undefined ——
   * 于是 `${factLines(...)}` 渲染成**空串**，整个「学情字段」段落消失。
   * 症状极具迷惑性：模型看不到事实，就开始编（同一份输入两次生成出
   * 互相矛盾的结论）。
   */
  readonly macros?: Readonly<
    Record<
      string,
      {
        readonly name: string;
        readonly params: readonly string[];
        readonly body: string;
      }
    >
  >;
}

export function defineFlow<Ctx>(flow: DeclaredFlow<Ctx>): DeclaredFlow<Ctx> {
  return flow;
}

export interface CompiledDeclaredFlow<Ctx> {
  readonly compiled: CompiledFlow<Ctx>;
  readonly response: Record<string, z.ZodType>;
}

export function compileDeclaredFlow<Ctx>(
  flow: DeclaredFlow<Ctx>,
  deps: BindDeps<Ctx>,
): Result<CompiledDeclaredFlow<Ctx>, CompileError> {
  const bound = bindNodes(flow.nodes, deps);
  if (bound.isErr()) return err({ flowId: flow.id, issues: [{ kind: "bind-error", message: bound.error }] });

  for (const n of flow.nodes) {
    if (n.kind !== "output") continue;
    for (const key of Object.keys(n.outputs)) {
      if (!key.startsWith(OUTPUT_PREFIX)) {
        return err({
          flowId: flow.id,
          issues: [{ kind: "bad-output-node", node: n.id, field: key }],
        });
      }
    }
  }

  const compiled = compileFlow<Ctx>({
    id: flow.id,
    seeds: flow.seeds,
    nodes: bound.value,
    exposes: Object.keys(responseShapes(flow)),
    requiredOutputs: flow.requiredOutputs ?? [],
    ...(flow.fieldTypes ? { fieldTypes: flow.fieldTypes } : {}),
  });
  if (compiled.isErr()) return err(compiled.error);

  return ok({ compiled: compiled.value, response: responseShapes(flow) });
}

/**
 * 响应字段 → 它的 zod 形状。
 *
 * ## 为什么不再只看 output 节点
 *
 * `output` 是虚拟端点：`output.reply = ...` 现在由产出节点（llm / assign /
 * function）**直接写**，不再有专门的 output 节点汇总。只扫 output 节点
 * 会得到 `{}`，于是 `pickResponse` 什么都不挑 —— 对外响应恒为空。
 *
 * 兼容旧定义：仍带 output 节点的数据照常收。
 */
function responseShapes<Ctx>(flow: DeclaredFlow<Ctx>): Record<string, z.ZodType> {
  const out: Record<string, z.ZodType> = {};
  for (const n of flow.nodes) {
    for (const [key, schema] of Object.entries(n.outputs ?? {})) {
      if (key.startsWith("output.")) out[key] = schema;
    }
  }
  return out;
}

export type DeclaredRunError =
  | { readonly kind: "invalid-flow"; readonly id: string; readonly reason: string }
  | { readonly kind: "dispatch"; readonly id: string; readonly error: DispatchError; readonly reason: string };

export function describeDeclaredError(e: DeclaredRunError): string {
  return e.reason;
}

export interface DeclaredOutcome {
  readonly response: Record<string, unknown>;
  readonly fields: Record<string, unknown>;
  readonly executed: readonly string[];
  readonly skipped: readonly string[];
}

export function runDeclaredFlow<Ctx>(
  flow: DeclaredFlow<Ctx>,
  seeds: Record<string, unknown>,
  deps: BindDeps<Ctx>,
): ResultAsync<DeclaredOutcome, DeclaredRunError> {
  /* ① 编译：同步操作，失败直接转成 DeclaredRunError */
  const built = compileDeclaredFlow(flow, deps);
  if (built.isErr()) return errAsync(compileFailure(flow.id, built.error));

  /* ② 派发 → ③ 组装响应 */
  return dispatch(built.value.compiled, seeds, {
    ctx: deps.ctx,
    ...(deps.onNodeEvent ? { onEvent: deps.onNodeEvent } : {}),
  })
    .mapErr(
      (e): DeclaredRunError => ({
        kind: "dispatch",
        id: flow.id,
        error: e,
        reason: describeDispatchError(e),
      }),
    )
    .map((outcome) => ({
      response: pickResponse(built.value.response, outcome.fields),
      fields: outcome.fields,
      executed: outcome.executed,
      skipped: outcome.skipped,
    }));
}

function compileFailure(
  id: string,
  e: import("./compile.js").CompileError,
): DeclaredRunError {
  return {
    kind: "invalid-flow",
    id,
    reason: describeCompileError(e),
  };
}

/**
 * 从 world 的全部字段里挑出「对外响应」那部分，并逐个过场景的 schema。
 *
 * 校验不过时保留原值（而不是丢掉）—— 坏值宁可让调用方看见，也不要静默
 * 变成 undefined；前面 `runScene` 还会用场景契约再校验一次。
 */
function pickResponse(
  shapes: Record<string, z.ZodType>,
  fields: Record<string, unknown>,
): Record<string, unknown> {
  const response: Record<string, unknown> = {};
  for (const [key, schema] of Object.entries(shapes)) {
    if (!(key in fields)) continue;
    const parsed = schema.safeParse(fields[key]);
    response[key.slice(OUTPUT_PREFIX.length)] = parsed.success ? parsed.data : fields[key];
  }
  return response;
}