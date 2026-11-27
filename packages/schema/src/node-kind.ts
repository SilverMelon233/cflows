/**
 * 节点类型：**唯一来源**。
 *
 * `NodeKind`（值）与 `NodeKind`（类型）同名 —— TS 的「声明合并」允许
 * 类型与值共用标识符，所以：
 *
 *     n.kind === NodeKind.Function      // 值，不写裸字符串
 *     const k: NodeKind = "function"    // 类型
 *
 * ## 为什么单独一个文件
 *
 * `store.ts` 与 `nodes.ts` 互相引用（schema ↔ 运行时节点定义），
 * 把常量放这里能避免循环依赖。
 *
 * ## 为什么不用 TS 的 `enum`
 *
 * `enum` 会产出运行期对象（增加体积），且与 zod 的 enum 是两套东西。
 * 这里用 `as const` 对象 + 从 zod 推导的类型，保证校验与类型同源。
 */

import { z } from "zod";

/** zod 校验用（唯一来源）。 */
export const NodeKindSchema = z.enum(["request", "function", "prompt", "llm", "output", "assign", "fail"]);

/** 从 zod 推导的联合类型。 */
export type NodeKind = z.infer<typeof NodeKindSchema>;

/**
 * 运行期常量。
 *
 * `satisfies` 保证每个值都是合法的 `NodeKind` —— 写错（如 `Llm："lmm"`）
 * 会立刻编译报错，而不是等到运行期才发现。
 */
export const NodeKind = {
  Request: "request",
  Function: "function",
  Prompt: "prompt",
  Llm: "llm",
  Output: "output",
  Assign: "assign",
  Fail: "fail",
} as const satisfies Record<string, NodeKind>;
