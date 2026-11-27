/**
 * cflows trace 格式 —— **纯类型定义**，无任何运行时依赖。
 *
 * ## 这个包为什么独立
 *
 * trace 是**对外产物**：看板、评测脚本、排障工具都会读它。它们只需要
 * 结构定义，不应该为此拉进整个引擎（含 39MB 的 z3-solver）。
 *
 * ## 只放类型，不放采集
 *
 * `Tracer` 类（采集实现：记录节点开始/结束、汇总 attempt、裁剪大字段）
 * 依赖引擎的 dispatch 事件与 LLM 调用，留在调用方。这里只定义
 * 「一条 trace 长什么样」。
 *
 * ## 版本
 *
 * 格式有变更时改 `TRACE_VERSION`，并在文档里说明兼容策略。
 */

import type { LlmPolicy, LlmAttempt, LlmAttemptSummary } from "./llm.js";

/** trace 格式版本。 */
export const TRACE_VERSION = 2;

export type SourceOrigin = "provided" | "fetched" | "cached";

/** 一个数据源的采集记录。 */
export interface SourceTrace {
  readonly id: string;
  readonly origin: SourceOrigin;
  readonly startedAt: number;
  readonly durationMs: number;
  readonly count: number;
  readonly bytes: number;
  readonly value: unknown;
  readonly usedByFragments: readonly string[];
  readonly error?: string;
}

/** 一个提示词片段的渲染记录。 */
export interface PromptTrace {
  readonly key: string;
  readonly id: string;
  readonly source: string | null;
  readonly separator: string;
  readonly template: string;
  readonly text: string;
  readonly chars: number;
  readonly isEmpty: boolean;
  readonly durationMs: number;
  readonly firstStep: string;
  readonly usedBySteps: readonly string[];
  readonly startedAt: number;
  readonly error?: string;
}

/** 一次 LLM 调用（`attempts` 逐次记录）。 */
export interface StepTrace {
  readonly id: string;
  readonly name?: string;
  readonly status: "ok" | "failed";
  readonly startedAt: number;
  readonly durationMs: number;
  readonly output: "text" | "json";
  readonly schema?: string | null;
  readonly schemaName?: string | null;
  readonly profile?: string;
  readonly policy?: LlmPolicy | null;
  readonly model?: string;
  readonly fallbackModel?: string;
}

/** 一个节点的执行记录。 */
export interface NodeTrace {
  readonly id: string;
  readonly kind: string;
  readonly start: number;
  readonly end: number;
  readonly durationMs: number;
  readonly status: "ok" | "failed" | "skipped";
  readonly error?: string;
  readonly skipReason?: string;
  readonly input?: Record<string, unknown>;
  readonly output?: Record<string, unknown>;
  readonly detail?: NodeDetail;
}

/**
 * 节点类型特有的明细。
 *
 * 用 discriminated union：读 trace 时按 `kind` 收窄，能拿到该类型独有的
 * 字段（如 llm 的 `attempts`）。这比「一堆 optional 字段」安全得多 ——
 * 那些字段什么时候有值全靠猜。
 */
export type NodeDetail =
  | { readonly kind: "request"; readonly from: Record<string, string> }
  | {
      readonly kind: "function";
      readonly fn: string;
      readonly bind: Record<string, string>;
    }
  | {
      readonly kind: "prompt";
      readonly text: string;
      readonly chars: number;
      readonly refs: readonly string[];
    }
  | {
      readonly kind: "llm";
      readonly mode: "text" | "object";
      readonly system: string;
      readonly user: string;
      readonly chars: { readonly system: number; readonly user: number };
      /** 本次调用实际生效的配置。 */
      readonly config?: {
        readonly profile: string | null;
        readonly model: string;
        readonly fallbackModel: string | null;
        readonly maxAttempts: number;
        readonly backoffMs: readonly number[];
      };
      /** 逐次尝试的明细（失败和成功都记）。 */
      readonly attempts?: readonly LlmAttempt[];
      /** 汇总（attempts 的派生值）。 */
      readonly summary?: LlmAttemptSummary;
      readonly schemaName?: string | null;
      readonly policy?: LlmPolicy | null;
    }
  | { readonly kind: "output"; readonly from: Record<string, string> };

export type TraceEventKind =
  | "source"
  | "prompt"
  | "step.start"
  | "step.end"
  | "node.start"
  | "node.end"
  | "node.failed"
  | "node.skip";

/** 一条时间线事件。 */
export interface TraceEvent {
  readonly seq: number;
  readonly at: number;
  readonly kind: TraceEventKind;
  readonly id: string;
  readonly note?: string;
  readonly error?: string;
  readonly durationMs?: number;
}

/** 请求摘要（不含完整请求体，避免大对象进 trace）。 */
export interface TraceRequest {
  readonly businessType: string;
  readonly query: string;
  readonly tags: string;
  readonly kbId: number | null;
  readonly historyCount: number;
  readonly studentCount: number;
  readonly providedKeys: readonly string[];
}

/** 一次执行的完整轨迹。 */
export interface Trace {
  readonly traceId: string;
  readonly api?: string;
  readonly scene: string;
  readonly consumer?: string;
  readonly startedAt: number;
  readonly finishedAt?: number;
  readonly durationMs: number;
  readonly request: TraceRequest;
  /** 执行顺序（节点 id 列表）。 */
  readonly trail: readonly string[];
  readonly sources: readonly SourceTrace[];
  readonly prompts: readonly PromptTrace[];
  readonly nodes: readonly NodeTrace[];
  /** world 全量快照。 */
  readonly data: Record<string, unknown>;
  readonly events: readonly TraceEvent[];
  readonly error?: string;
}

/* ══════════════ 序列化 ══════════════ */

/**
 * 把 trace 序列化成 JSON 字符串。
 *
 * 为什么单独提供而不是让调用方 `JSON.stringify`：
 *   - 统一处理 `undefined`（JSON.stringify 会丢掉，但读方需要知道字段存在）
 *   - 未来要加压缩/分片时可以只改这里
 */
export function serializeTrace(trace: Trace): string {
  return JSON.stringify(trace);
}

/**
 * 从 JSON 字符串反序列化。
 *
 * **不做结构校验** —— trace 是只读诊断数据，历史版本的字段可能缺失。
 * 需要严格校验时由调用方自己上 zod。
 */
export function deserializeTrace(json: string): Trace {
  return JSON.parse(json) as Trace;
}
