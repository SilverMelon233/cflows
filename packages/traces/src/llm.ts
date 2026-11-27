/**
 * LLM 调用的**纯类型**定义。
 *
 * 这些类型描述「一次模型调用长什么样」，与具体 SDK（ai / openai / …）
 * 无关 —— 所以放在 traces 包里，让外部工具读 trace 时不必拉整个引擎。
 */

/** 一次调用的策略（模型、重试、退避）。 */
export interface LlmPolicy {
  /** 主模型 id。 */
  readonly model: string;
  /** 主模型失败后切到哪个。 */
  readonly fallback?: string;
  readonly maxAttempts: number;
  readonly backoffMs: readonly number[];
}

/** 本次调用实际生效的配置（节点级覆盖 + 档位默认值合并后）。 */
export interface ResolvedLlmConfig {
  readonly profile: string | null;
  readonly model: string;
  readonly fallbackModel: string | null;
  readonly maxAttempts: number;
  readonly backoffMs: readonly number[];
}

/** 失败后的处置。 */
export type RetryAction = "switch_model" | "retry_same" | "give_up";

/** 一次尝试的明细（失败和成功都记）。 */
export interface LlmAttempt {
  /** 第几次尝试（1 起）。 */
  readonly attempt: number;
  /** 本次用的模型（切过模型后会变）。 */
  readonly model: string;
  /** 本次开始时间（绝对毫秒时间戳）。 */
  readonly startedAt: number;
  /** 本次耗时。 */
  readonly ms: number;
  /** 本次之前等待了多久（退避）。 */
  readonly waitedMs: number;
  readonly status: "ok" | "failed";
  /** HTTP 状态码；没有 HTTP 交互（输出解析失败）时为 null。 */
  readonly httpStatus: number | null;
  /** 模型停止原因（成功时也有：stop / length / …）。 */
  readonly finishReason: string | null;
  readonly usage?: { readonly input: number; readonly output: number };
  /** 失败详情。 */
  readonly error?: { readonly kind: string; readonly message: string };
  /** 输出不可解析时的原始文本前 200 字。 */
  readonly rawOutputPrefix?: string;
  /** 失败后的处置（成功时没有）。 */
  readonly action?: RetryAction;
}

/** 一次调用的汇总（由 attempts 派生）。 */
export interface LlmAttemptSummary {
  readonly status: "ok" | "failed";
  readonly totalMs: number;
  readonly attemptCount: number;
  readonly usedModel: string;
  /** 是否切过模型。 */
  readonly switched: boolean;
  /** 失败种类的集合。 */
  readonly failureKinds: readonly string[];
}
