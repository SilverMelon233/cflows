/**
 * **编辑器 API 契约** —— 宿主注入，cflows 不碰 HTTP/DB。
 *
 * 前端（Svelte/React/Vue 都行）实现这个接口，编辑器内核只调这些方法。
 * 每个方法的返回形状都是 cflows 的公共类型（FlowPackage / AstGraph 等）。
 */

import type { FlowFile } from "@silvermelon233/cflows-dsl";

/** 一份 flow 包的文件（路径相对包根，`/` 分隔）。 */
export interface EditorFlowFile {
  readonly path: string;
  readonly content: string;
}

/** 校验结果（源码 → 错误列表；空数组=通过）。 */
export interface EditorCheckError {
  readonly line: number;
  readonly column: number;
  readonly message: string;
  readonly hint?: string;
}

/**
 * 编辑器对宿主的最小依赖面。**纯数据进出，不含任何 UI/框架概念。**
 *
 * 宿主用 HTTP 实现（打自己的后端），或用纯函数实现（浏览器本地算）。
 */
export interface CflowsEditorApi {
  /** 读取某快照的整包文件。 */
  loadSource(scene: string, snapshot: string): Promise<{ files: readonly EditorFlowFile[] }>;
  /** 写回整包文件（保存草稿）。 */
  saveSource(scene: string, snapshot: string, files: readonly EditorFlowFile[]): Promise<void>;
  /** 校验源码（整包）→ 错误列表。 */
  validateSource(scene: string, files: readonly EditorFlowFile[]): Promise<readonly EditorCheckError[]>;
  /** 取 AST 图（供可视化渲染）。返回形状见 `AstGraphDTO`。 */
  graph(scene: string, snapshot: string): Promise<unknown>;
  /** 对某个节点应用一次可视化修改 → 返回新源码文件。 */
  patch(
    scene: string,
    snapshot: string,
    op: { stmt: string; op: string; [k: string]: unknown },
  ): Promise<{ files: readonly EditorFlowFile[] }>;
}

/** 只要 `FlowFile[]` 兼容即可（供内部转换）。 */
export type { FlowFile };
