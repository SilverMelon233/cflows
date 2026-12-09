/**
 * **编辑器 API 契约** —— 宿主注入，cflows 不碰 HTTP/DB。
 *
 * 前端（Svelte/React/Vue 都行）实现这个接口，编辑器组件只调这些方法。
 * 返回形状都是 cflows 的公共类型。
 */

import type { FieldType } from "@silvermelon233/cflows-schema";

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
  readonly status: "draft" | "released" | string;
  readonly contract: EditorContract | null;
}

/** 一次可视化修改操作（对应后端 `/patch` 的 body）。 */
export interface EditorPatchOp {
  readonly kind?: string;
  readonly stmt: string;
  readonly op?: string;
  readonly [k: string]: unknown;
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
  /** 取已保存源码的 AST 图 DTO（形状见 `AstGraphDTO`，可含 diagnostics）。 */
  graph(scene: string, snapshot: string): Promise<unknown>;
  /**
   * 用**编辑中的源码**出图（不改库），返回图 + 诊断。
   * 宿主可不实现（不实现则编辑器只在保存后/刷新时按库出图）。
   */
  graphPreview?(scene: string, files: readonly EditorFlowFile[]): Promise<unknown>;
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
