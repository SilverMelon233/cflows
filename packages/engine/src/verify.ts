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

import { err, ok, type Result } from "neverthrow";

import { compileFlow, describeCompileError, type CompileError } from "./compile.js";
import { buildNodes, type MaterializeContext } from "./materialize.js";
import { bindNodes } from "./nodes.js";
import type { StoredFlow } from "./store.js";
import {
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
  readonly stage: "definition" | "graph" | "proof";
}

export interface VerifyOptions extends MaterializeContext {
  /**
   * z3 单次求解超时（毫秒）。默认 5000。
   *
   * 超时不算「证明失败」而是「无法证明」—— 仍然拒绝发布（保守），
   * 但错误信息会说明是超时。复杂 flow 可以调大。
   */
  readonly timeoutMs?: number;

  /**
   * 模板里可用的**函数名**（helper 注册表 + 语言内建函数）。
   *
   * ## 为什么要检查
   *
   * 模板写错 helper 名（`${len2(x)}`）能通过类型检查、也能通过 z3 证明 ——
   * 直到线上第一次渲染那个节点才报。这属于「定义错误」，必须在发布前拦。
   *
   * ## 为什么是注入
   *
   * engine 不能依赖 dsl（dsl → engine，反向成环），而「模板里调了哪些
   * helper」需要 dsl 的模板解析器。所以由调用方提供：
   *
   *   availableHelpers  已注册的 helper 名（含语言内建）
   *   templateHelpers   模板正文 → 调用的 helper 名列表
   *
   * 不传 = 跳过这项检查（向后兼容，但建议传）。
   */
  readonly availableHelpers?: readonly string[];
  readonly templateHelpers?: (template: string) => readonly string[];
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

  /*
   * ⓪ 模板 helper 引用检查。
   *
   * 放在最前面：这类错误最直接（写错名字），没必要等类型推导和 z3。
   * 两个注入点都给了才检查 —— 否则无法判断「未注册」。
   */
  const helperProblem = checkTemplateHelperRefs(flow, options);
  if (helperProblem) {
    return err({ flow: flow.name, stage: "definition", reason: helperProblem });
  }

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
    callLlm: async () => {
      /* 编译期不会调用模型 —— 这里只是满足类型 */
      throw new Error("verify 阶段不该调用 LLM");
    },
    renderPrompt: () => "",
  } as never);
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
  failures.push(...proof);

  if (failures.length > 0) {
    return err({
      flow: flow.name,
      stage: "proof",
      reason: [`flow ${flow.name} 未通过形式化证明（拒绝发布）：`, ...failures].join("\n"),
    });
  }

  return ok({ ms: Date.now() - t0 });
}

/** 跑三组证明，返回失败说明（空数组 = 全部通过）。 */
async function proveFlow(
  compiled: {
    table: Readonly<Record<string, import("@silvermelon233/cflows-schema").FieldType>>;
    producers: ReadonlyMap<string, readonly { id: string; when?: unknown }[]>;
    requiredOutputs: readonly string[];
  },
  _fieldTypes: ReadonlyMap<string, import("@silvermelon233/cflows-schema").FieldType>,
  _timeoutMs?: number,
): Promise<string[]> {
  const failures: string[] = [];
  const table = compiled.table as never;

  /* ① 互斥：同一字段的多个生产者，条件不能同时成立 */
  for (const [field, nodes] of compiled.producers) {
    if (nodes.length <= 1) continue;
    const withWhen = nodes.filter(
      (n): n is typeof n & { when: import("@silvermelon233/cflows-schema").Cond } =>
        n.when !== undefined,
    );
    /* 缺 when 的情况 compileFlow 已报 */
    if (withWhen.length !== nodes.length) continue;

    const mx = await proveMutualExclusion({
      table,
      producers: withWhen.map((n) => ({ id: n.id, when: n.when })),
    } as never);

    if (!mx.exclusive) {
      failures.push(
        `  字段 ${field} 的多个生产者条件可能同时成立：\n` +
          `    ${mx.conflict?.a} 与 ${mx.conflict?.b} 在 ${mx.conflict?.witness} 下都会生效\n` +
          `    → 引擎对字段是独占写入，这种情况运行期必然冲突。`,
      );
    }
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

    const ex = await proveExhaustive({
      table,
      producers: withWhen.map((n) => ({ id: n.id, when: n.when })),
    } as never);

    if (!ex.exhaustive) {
      failures.push(
        `  必需字段 ${field} 的条件没有覆盖全部取值：\n` +
          `    当 ${ex.uncovered} 时，没有任何生产者会生效\n` +
          `    → 运行期会报缺失输入。补一个兜底分支（通常是 else）。`,
      );
    }
  }

  /* ③ 可达：每个响应字段都能被产出 */
  const queries = buildQueries(compiled as never, new Set(compiled.requiredOutputs) as never);
  for (const q of queries) {
    const r = await verifyCoverage(q);
    if (!r.proved) {
      failures.push(`  响应字段 ${q.field} 无法保证产出：${r.counterexample ?? "（未给出反例）"}`);
    }
  }

  return failures;
}

/**
 * 找出模板里引用了**未注册**的 helper。
 *
 * 返回 null 表示没问题（或调用方没提供检查能力）。
 *
 * 只扫 `prompt` 节点的模板正文 —— 目前只有它带模板。
 * `if` / `for` 是模板**语言关键字**，不会出现在 helper 调用结果里。
 */
export function checkTemplateHelperRefs(
  flow: StoredFlow,
  options: VerifyOptions,
): string | null {
  const available = options.availableHelpers;
  const extract = options.templateHelpers;
  if (!available || !extract) return null;

  const known = new Set(available);
  const problems: string[] = [];

  for (const n of flow.nodes) {
    if (n.kind !== "prompt") continue;
    for (const name of extract(n.template)) {
      if (!known.has(name)) problems.push(`  • ${n.id}：${name}`);
    }
  }

  if (problems.length === 0) return null;

  return [
    `flow ${flow.name} 的模板引用了未注册的 helper（拒绝发布）：`,
    ...problems,
    "",
    `→ 可用的名字：${[...known].sort().join(", ")}`,
    "→ 自定义 helper 用 defineHelper 注册。",
  ].join("\n");
}
