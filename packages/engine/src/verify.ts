/**
 * 发布期校验：结构 + 类型 + **z3 形式化证明**。
 *
 * ## 为什么单独一个入口
 *
 * 「能编译」不等于「正确」。一个 flow 可能：
 *
 *   - 两个分支条件有交集 → 运行期两个节点同时写同一字段 → 冲突崩溃
 *   - 分支没覆盖全部取值 → 某些输入下没有任何节点产出 → 静默空响应
 *   - 响应字段没有生产者 → 永远拿不到
 *
 * 这三类问题靠手写测试很难穷尽（跨字段联合条件组合爆炸），所以用 SMT
 * 求解器证明。这一步是 cflows 的核心价值 —— 它让「发布」成为一个
 * **有数学保证**的动作。
 *
 * ## 代价与取舍
 *
 * z3 是必需依赖（39MB WASM）。模块加载即 eager 初始化；环境问题会抛
 * `Z3UnavailableError` 而不是伪装成「证明失败」。
 */

import { ResultAsync, err, ok, type Result } from "neverthrow";

import { compileFlow, describeCompileError, type CompileError } from "./compile.js";
import { buildNodes, type MaterializeContext } from "./materialize.js";
import { bindNodes } from "./nodes.js";
import type { StoredFlow } from "./store.js";
import {
  Z3UnavailableError,
  buildQueries,
  proveExhaustive,
  proveMutualExclusion,
  verifyCoverage,
} from "./coverage.js";

export interface VerifyError {
  readonly flow: string;
  /** 人类可读的原因（含反例 / 缺口 / 冲突节点）。 */
  readonly reason: string;
  /** 失败阶段，便于调用方分类处理。 */
  /**
   * 失败阶段。
   *
   *   env         z3 加载失败 —— **部署问题**，不是 flow 写错
   *   definition  定义有误（编译不过）
   *   graph       图结构问题（互斥/穷尽/可达）
   *   proof       形式化证明发现缺口
   */
  readonly stage: "env" | "definition" | "graph" | "proof";
}

export interface VerifyOptions extends MaterializeContext {
  /**
   * z3 单次求解超时（毫秒）。默认 5000。
   *
   * 超时不算「证明失败」而是「无法证明」—— 仍然拒绝发布（保守），
   * 但错误信息会说明是超时。复杂 flow 可以调大。
   */
  readonly timeoutMs?: number;

}

/**
 * 校验一份 flow 是否可以发布。
 *
 * 依次做：
 *   ① 定义检查：物化（含类型推导、模板输入、字段类型一致性）
 *   ② 图检查：编译（依赖成环、缺 when、消费者类型不符）
 *   ③ 形式化证明：z3 验证互斥 / 穷尽 / 响应可达
 */
export async function verifyStoredFlowForPublish(
  flow: StoredFlow,
  options: VerifyOptions = {},
): Promise<Result<{ ms: number }, VerifyError>> {
  const t0 = Date.now();

  /* ① 物化 —— 类型推导在这里完成 */
  const built = buildNodes(flow, options);
  if (built.isErr()) {
    return err({
      flow: flow.name,
      stage: "definition",
      reason: [`flow ${flow.name} 定义有误：`, ...built.error.issues.map((i) => `  ${i}`)].join("\n"),
    });
  }

  /* ② 绑定 + 编译 */
  const bound = bindNodes(built.value.nodes, {
    ctx: {},
    /*
     * verify 阶段**不会**调用模型 —— 这里只是满足类型。
     *
     * 但如果真的被调到（说明编译流程出了 bug），返回错误而不是 throw：
     * 运行期不允许抛，调用方拿到的是「这份 flow 在验证阶段尝试调模型」
     * 这种可读的失败，而不是一个栈。
     */
    callLlm: async () => err({ message: "verify 阶段不该调用 LLM", retryable: false }),
    renderPrompt: () => "",
  });
  if (bound.isErr()) {
    return err({ flow: flow.name, stage: "definition", reason: bound.error });
  }

  /*
   * 必需字段：对外响应键 **+ 它们读的中间字段**（`__out.*`）。
   *
   * 只算前者会漏掉最危险的漏配：`if c { output.x = ... }` 没写 else 时，
   * output 节点本身无条件（所以「互斥/穷尽」看不出问题），真正缺的是
   * 中间字段在某些取值下没人产出。
   */
  const requiredOutputs = [
    ...new Set([
      ...Object.keys(flow.outputs ?? {}),
      /*
       * 用**物化前**的节点（`built.value.nodes`）取 from —— 物化后是
       * `NodeDef`（只有 outputs，没有 from），取不到。
       */
      ...built.value.nodes
        .filter((n) => n.kind === "output")
        .flatMap((n) => Object.values((n as { from?: Record<string, string> }).from ?? {})),
    ]),
  ];

  const compiled = compileFlow({
    id: flow.name,
    seeds: {},
    nodes: bound.value,
    exposes: Object.keys(flow.outputs ?? {}),
    requiredOutputs,
    fieldTypes: built.value.fieldTypes,
  });
  if (compiled.isErr()) {
    return err({
      flow: flow.name,
      stage: "graph",
      reason: describeCompileError(compiled.error as CompileError),
    });
  }

  /* ③ 形式化证明 */
  const failures: string[] = [];
  const proof = await proveFlow(compiled.value, built.value.fieldTypes, options.timeoutMs);
  if (proof.isErr()) {
    /*
     * z3 加载失败 —— **环境故障**，不是 flow 的问题。
     *
     * 单独一个 stage，让调用方能区分「该改 flow」和「该修部署」。
     */
    return err({
      flow: flow.name,
      stage: "env",
      reason: proof.error.message,
    });
  }
  failures.push(...proof.value);

  if (failures.length > 0) {
    return err({
      flow: flow.name,
      stage: "proof",
      reason: [`flow ${flow.name} 未通过形式化证明（拒绝发布）：`, ...failures].join("\n"),
    });
  }

  return ok({ ms: Date.now() - t0 });
}

/**
 * 跑三组证明。
 *
 * 返回 `ResultAsync<string[], Z3UnavailableError>`：
 *   Ok(失败说明数组)  空数组 = 全部通过
 *   Err(z3 加载失败)  **环境故障**，与「flow 写错了」必须分开
 *
 * z3 是必需依赖（39MB WASM）。它加载不了时，让用户看到「响应字段 X
 * 无法保证产出：Cannot find module z3-solver」会误导成 flow 有问题。
 */
async function proveFlow(
  compiled: {
    table: Readonly<Record<string, import("@silvermelon233/cflows-schema").FieldType>>;
    producers: ReadonlyMap<string, readonly {
      readonly id: string;
      readonly inputs: Readonly<Record<string, import("./compile.js").SchemaRef>>;
      readonly when?: import("@silvermelon233/cflows-schema").Cond;
    }[]>;
    requiredOutputs: readonly string[];
  },
  _fieldTypes: ReadonlyMap<string, import("@silvermelon233/cflows-schema").FieldType>,
  _timeoutMs?: number,
): Promise<Result<string[], Z3UnavailableError>> {
  const failures: string[] = [];
  const table = compiled.table;

  /**
   * 把 `ResultAsync` 的结果并进 `failures`。
   *
   * 环境错误（z3 加载不了）**原样上抛** —— 它与「证明失败」是两件事，
   * 混进 `failures` 会让用户以为 flow 写错了。
   */
  const step = async <T>(
    rAsync: ResultAsync<T, Z3UnavailableError>,
    onOk: (v: T) => void,
  ): Promise<Z3UnavailableError | null> => {
    const r = await rAsync;
    if (r.isErr()) return r.error;
    onOk(r.value);
    return null;
  };

  /* ① 互斥：同一字段的多个生产者，条件不能同时成立 */
  for (const [field, nodes] of compiled.producers) {
    if (nodes.length <= 1) continue;
    const withWhen = nodes.filter(
      (n): n is typeof n & { when: import("@silvermelon233/cflows-schema").Cond } =>
        n.when !== undefined,
    );
    /* 缺 when 的情况 compileFlow 已报 */
    if (withWhen.length !== nodes.length) continue;

    const env = await step(
      proveMutualExclusion({
        table,
        producers: withWhen.map((n) => ({ id: n.id, when: n.when })),
      }),
      (mx) => {
        if (!mx.exclusive) {
          failures.push(
            `  字段 ${field} 的多个生产者条件可能同时成立：\n` +
              `    ${mx.conflict?.a} 与 ${mx.conflict?.b} 在 ${mx.conflict?.witness} 下都会生效\n` +
              `    → 引擎对字段是独占写入，这种情况运行期必然冲突。`,
          );
        }
      },
    );
    if (env) return err(env);
  }

  /* ② 穷尽：必需字段必须至少有一个生产者生效 */
  const required = new Set(compiled.requiredOutputs);
  for (const [field, nodes] of compiled.producers) {
    if (!required.has(field)) continue;
    /*
     * **不要因为「只有一个生产者」就跳过** —— 单分支且带条件时，
     * 条件不成立的那些取值下没有任何节点产出（这正是「漏写 else」）。
     *
     * 只有「单个生产者且无条件」才必然覆盖，那时跳过才安全。
     */
    if (nodes.length === 1 && nodes[0]!.when === undefined) continue;

    const withWhen = nodes.filter(
      (n): n is typeof n & { when: import("@silvermelon233/cflows-schema").Cond } =>
        n.when !== undefined,
    );
    if (withWhen.length !== nodes.length) continue;

    const env = await step(
      proveExhaustive({
        table,
        producers: withWhen.map((n) => ({ id: n.id, when: n.when })),
      }),
      (ex) => {
        if (!ex.exhaustive) {
          failures.push(
            `  必需字段 ${field} 的条件没有覆盖全部取值：\n` +
              `    当 ${ex.uncovered} 时，没有任何生产者会生效\n` +
              `    → 运行期会报缺失输入。补一个兜底分支（通常是 else）。`,
          );
        }
      },
    );
    if (env) return err(env);
  }

  /* ③ 可达：每个响应字段都能被产出 */
  const queries = buildQueries(compiled, new Set(compiled.requiredOutputs));
  for (const q of queries) {
    const env = await step(verifyCoverage(q), (r) => {
      if (!r.proved) {
        failures.push(`  响应字段 ${q.field} 无法保证产出：${r.counterexample ?? "（未给出反例）"}`);
      }
    });
    if (env) return err(env);
  }

  return ok(failures);
}

