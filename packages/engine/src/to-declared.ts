/**
 * `StoredFlow` → `DeclaredFlow`（物化成可执行节点）。
 *
 * ## 这是生产路径的一环
 *
 * `runScene`（engine/api.ts）与测试都走这里：
 *
 *     StoredFlow（数据库里的定义） → buildNodes → DeclaredFlow
 *
 * `buildNodes` 读 `flow.fieldTypes`（checker 不动点推导的冻结结果）再物化
 * —— 所以执行节点的输入类型是**真实的**，不是占位。
 *
 * ## 曾经的 YAML 测试快照已删除
 *
 * 本文件原先还有 `loadStoredFlowYaml` / `loadDeclaredFlow`，读的是
 * `test/flows.snapshot.json`（一份「导出的 YAML 定义」）。
 *
 * 迁移到 `.flow` 后那套路径已经没有意义：
 *
 *   - 定义源只有一处：**仓库里的 `flows/*.flow`**（经 parse→check→lower）
 *   - 再维护一份 YAML 快照等于把同一份语义存两遍，改一处忘另一处就漂移
 *   - 更要命的是它绕过 `.flow` 的检查（类型检查 / 模板检查都不跑）
 *
 * 现在测试直接用 `flows/*.flow`（见 test/flow-reply.test.ts 的 lowerReplyFlow）。
 */

import { err, ok, type Result } from "neverthrow";
import type { InvariantError } from "@silvermelon233/cflows-schema";

import type { StoredFlow } from "./store.js";
import { buildNodes } from "./materialize.js";
import type { AnyNode } from "./nodes.js";
import type { DeclaredFlow } from "./define.js";

export function toDeclared(
  flow: StoredFlow,
  ctx?: import("./materialize.js").MaterializeContext,
): Result<DeclaredFlow<unknown> & {
  /** 全字段类型表 —— `runDeclaredFlow` / `compileFlow` 需要它做权威判定。 */
  readonly fieldTypes: ReadonlyMap<string, import("@silvermelon233/cflows-schema").FieldType>;
}, InvariantError> {
  /*
   * 用 buildNodes（收集类型 → 物化），不要直接 materialize ——
   * 后者拿不到字段类型表时，prompt 的输入类型推不出来。
   */
  const built = buildNodes(flow, ctx);
  if (built.isErr()) {
    return err(
      `flow ${flow.name} 定义有误：\n${built.error.issues.map((i) => `  ${i}`).join("\n")}`,
    );
  }

  /*
   * 必需响应字段 = **所有被写入的 `output.*` 字段**。
   *
   * ## 为什么不再从 output 节点推导
   *
   * `output` 现在是虚拟端点：`output.text = ...` 就是普通 assign，
   * 不再有专门的 output 节点把它们汇总起来。所以直接从节点写入里扫。
   *
   * ## 为什么必须推
   *
   * 不推的话 `verifyStoredFlowForPublish` 的「穷尽」证明会跳过所有字段
   * （它只查 required），于是「分支没覆盖全部取值」这种最危险的配置
   * 会被放过（实测踩过）。
   */
  const requiredOutputs = [
    ...new Set(
      built.value.nodes.flatMap((n) => {
        const src = n as { from?: Record<string, string>; assign?: Record<string, unknown> };
        /* assign 的键就是目标字段；from 的键是读的字段（output 节点时代） */
        return [
          ...Object.keys(src.assign ?? {}),
          ...(n.kind === "output" ? Object.keys(src.from ?? {}) : []),
        ];
      }),
    ),
  ].filter((f) => f.startsWith("output."));

  return ok({
    id: flow.name,
    ...(flow.description ? { description: flow.description } : {}),
    seeds: {},
    nodes: built.value.nodes as readonly AnyNode<unknown>[],
    /*
     * 对外暴露的字段 = 响应字段（`output.*`）。
     *
     * `StoredFlow.outputs` 是 lower 从契约展开的 `<key> → 类型`，
     * 加上 `output.` 前缀就是完整路径。
     */
    exposes: Object.keys(flow.outputs ?? {}),
    ...(requiredOutputs.length > 0 ? { requiredOutputs } : {}),
    /*
     * **把类型表带出去**：下游 `compileFlow` 用它做权威判定。
     * 不带的话 compileFlow 只能从节点的 zod outputs 反推 ——
     * 那是第二套判定，与 TypeEnv 各自演进（这正是之前修过的缺陷）。
     */
    fieldTypes: built.value.fieldTypes,
    /*
     * **模板宏必须跟着搬。**
     *
     * 漏了它，运行期 `makeDepsForFlow` 读到 undefined → 宏调用渲染成空串。
     * 与当年漏传 `fieldTypes` 是同一类缺陷（结构体字段搬家时漏一个）。
     */
    ...(flow.macros ? { macros: flow.macros } : {}),
  });
}

/** 旧名别名（迁移期兼容）。 */
export const storedToDeclared = toDeclared;
