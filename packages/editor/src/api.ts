/**
 * **编辑器 API 契约** —— 宿主注入，cflows 不碰 HTTP/DB。
 *
 * 前端（Svelte/React/Vue 都行）实现这个接口，编辑器组件只调这些方法。
 * 返回形状都是 cflows 的公共类型。
 */

import type { FieldType } from "@silvermelon233/cflows-schema";
import type { AstGraphDTO } from "./ast-graph.js";

/** 一份 flow 包的文件（路径相对包根，`/` 分隔）。 */
export interface EditorFlowFile {
  readonly path: string;
  readonly content: string;
}

/** 校验 / 编译错误。 */
export interface EditorCheckError {
  readonly line: number;
  readonly column: number;
  readonly message: string;
  readonly hint?: string;
}

/** 编辑器的场景契约（供展示 + 试跑）。 */
export interface EditorContract {
  readonly name: string;
  readonly inputKey: string;
  readonly outputKind: string;
  readonly input: FieldType | null;
  readonly output: FieldType | null;
}

/** 快照元信息。 */
export interface EditorSnapshotMeta {
  /** 草稿 / 已发布。宿主可返回其它自定义状态串，前端据此显示但不当强约束。 */
  readonly status: "draft" | "released" | (string & {});
  readonly contract: EditorContract | null;
}

/**
 * 一次可视化修改操作（对应后端 `/patch` 的 body）。
 *
 * 与 `cflows-dsl` 的 `PatchOp` 保持结构一致；这里本地定义是为了让
 * editor 包**不依赖 dsl**（编辑器内核要轻，只依赖 schema）。`stmt` 是
 * 语句路径 id，其余字段按 `kind` 区分。
 */
export type EditorPatchOp =
  | { readonly kind: "setTarget"; readonly stmt: string; readonly target: string }
  | {
      readonly kind: "setLlm";
      readonly stmt: string;
      readonly mode?: "text" | "object";
      readonly profile?: string;
      readonly model?: string;
      readonly fallbackModel?: string;
      readonly maxAttempts?: string;
      readonly backoffMs?: string;
      readonly returns?: string;
    }
  | { readonly kind: "setLlmProfile"; readonly stmt: string; readonly profile: string }
  | { readonly kind: "setCond"; readonly stmt: string; readonly cond: string }
  | { readonly kind: "removeStmt"; readonly stmt: string }
  | { readonly kind: "setExpr"; readonly stmt: string; readonly expr: string }
  | {
      readonly kind: "setFail";
      readonly stmt: string;
      readonly mode?: "critical" | "retryable";
      readonly message?: string;
    }
  | {
      readonly kind: "addStmt";
      readonly at: string;
      readonly source: string;
      readonly cond?: string | null;
    };

/** 编辑器取到的图结果：AST 图 + 编译诊断（诊断不阻断出图）。 */
export interface EditorGraphResult extends AstGraphDTO {
  /** 类型/promptfn/prompt 等编译问题；有它仍应正常画图，只标记「树不完备」。 */
  readonly diagnostics?: readonly EditorCheckError[];
}

/**
 * 编辑器对宿主的最小依赖面。**纯数据进出，不含 UI/框架概念。**
 *
 * 宿主用 HTTP 实现（打自己的后端），或用纯函数实现（浏览器本地算）。
 */
export interface CflowsEditorApi {
  /** 某快照名属于哪个场景（名字只在场景内唯一）。找不到返回 null。 */
  findScene(snapshot: string): Promise<string | null>;
  /** 读取快照元信息（状态 + 契约）。 */
  getSnapshot(scene: string, snapshot: string): Promise<EditorSnapshotMeta>;
  /** 读取整包文件。 */
  loadSource(scene: string, snapshot: string): Promise<{ files: readonly EditorFlowFile[] }>;
  /** 写回整包文件（保存草稿）。 */
  saveSource(scene: string, snapshot: string, files: readonly EditorFlowFile[]): Promise<void>;
  /** 校验整包源码 → 错误列表（空=通过）。可返回节点数等附加信息。 */
  validateSource(
    scene: string,
    files: readonly EditorFlowFile[],
  ): Promise<{ ok: boolean; errors: readonly EditorCheckError[]; nodes?: number }>;
  /** 取已保存源码的 AST 图 DTO（形状见 `EditorGraphResult`，可含 diagnostics）。 */
  graph(scene: string, snapshot: string): Promise<EditorGraphResult>;
  /**
   * 用**编辑中的源码**出图（不改库），返回图 + 诊断。
   * 宿主可不实现（不实现则编辑器只在保存后/刷新时按库出图）。
   */
  graphPreview?(scene: string, files: readonly EditorFlowFile[]): Promise<EditorGraphResult>;
  /** 对某个语句应用一次可视化修改 → 返回主文件新源码。 */
  patch(
    scene: string,
    snapshot: string,
    op: EditorPatchOp,
  ): Promise<{ source: string }>;
}

/**
 * **可选的**试跑能力（宿主不提供则不显示试跑区）。
 *
 * 编辑器边界只到「改/存/校验/图」；试跑要提交任务、轮询，属于宿主业务，
 * 所以单列成可选接口，由宿主决定是否注入。
 */
export interface CflowsEditorRunApi {
  /** 提交一次试跑任务，返回 taskId。 */
  submitRun(scene: string, snapshot: string, input: unknown): Promise<string>;
  /** 轮询任务直到终态。 */
  waitRun(scene: string, taskId: string): Promise<{ status: string; result?: unknown; error?: string }>;
}
