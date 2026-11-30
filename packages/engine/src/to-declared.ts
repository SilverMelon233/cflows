/**
 * `StoredFlow` → `DeclaredFlow`（物化成可执行节点）。
 *
 * ## 这是生产路径的一环
 *
 * `runScene`（engine/api.ts）与测试都走这里：
 *
 *     StoredFlow（数据库里的定义） → buildNodes → DeclaredFlow
 *
 * `buildNodes` 内部先 `collectFieldTypes`（统一 TypeEnv 推导全部字段类型）
 * 再物化 —— 所以执行节点的输入类型是**真实的**，不是占位。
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
}, string> {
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
   * 必需响应字段 = output 节点 from 的 key 集合。
   *
   * 不推导的话 `verifyStoredFlowForPublish` 的「穷尽」证明会跳过所有字段
   * （它只查 required），于是「分支没覆盖全部取值」这种最危险的配置
   * 会被放过（实测踩过）。
   */
  const requiredOutputs = [
    ...new Set([
      /* 对外响应键（output 节点的 from key） */
      ...built.value.nodes
        .filter((n) => n.kind === "output")
        .flatMap((n) => Object.keys((n as { from?: Record<string, string> }).from ?? {})),
      /*
       * **以及它们读的中间字段**（`__out.label`）。
       *
       * 为什么两者都要：output 节点本身通常无条件，所以「穷尽」检查看不出
       * 缺口；真正可能没人产出的是它读的中间字段 —— `.flow` 里写
       * `if c { output.label = ... }` 而漏了 else 时，`__out.label`
       * 在某些取值下没有生产者。只用 `output.label` 会把这种漏配放过
       * （实测踩过）。
       */
      ...built.value.nodes
        .filter((n) => n.kind === "output")
        .flatMap((n) => Object.values((n as { from?: Record<string, string> }).from ?? {})),
    ]),
  ];

  return ok({
    id: flow.name,
    ...(flow.description ? { description: flow.description } : {}),
    seeds: {},
    nodes: built.value.nodes as readonly AnyNode<unknown>[],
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
