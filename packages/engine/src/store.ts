/**
 * `StoredFlow` / `StoredNode` 的**类型入口**（定义在 schema 包 —— 它们是纯
 * 数据形状，与存储实现无关）。
 *
 * 这里只做**类型** re-export，让 engine 的内部模块不必都改成跨包导入。
 * **不** re-export 整个 schema 包 —— 那会让 `cflows-engine` 的公共 API
 * 凭空多出 schema 的全部符号（历史遗留的泄漏，已收敛）。
 *
 * 存库（MySQL / Redis / 对象存储）是宿主的事，本文件不含任何存储实现。
 */
export type { StoredFlow, StoredNode } from "@silvermelon233/cflows-schema";
