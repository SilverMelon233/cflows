/**
 * 五类节点的执行实现：request / function / prompt / llm / output。
 *
 * 节点声明（AnyNode）是纯数据，可序列化、可跨请求复用；
 * `bindNode()` 把它绑成本请求的 `NodeDef`（闭包了 llm 与渲染器）。
 *
 * **不要把 llm/ctx 闭包进声明** —— 编译产物是跨请求复用的，
 * 闭包进去就只能服务第一个请求（trace 会静默丢失）。
 */

import { NodeKind, type InvariantError } from "@silvermelon233/cflows-schema";
import { err, ok, type Result } from "neverthrow";
import type { z } from "zod";

import type { Cond } from "@silvermelon233/cflows-schema";
import { fatalFailure, retryFailure, type NodeDef, type NodeFailure } from "./compile.js";
import { getFunction } from "./functions.js";

interface CommonNode {
  readonly id: string;
  readonly name?: string;
  readonly inputs: Record<string, z.ZodType>;
  /**
   * 纯依赖字段：节点必须等它们产出，但**不读它们的值**、也不参与类型校验。
   *
   * 用途：`{{#if x}}` 只用到真假、不取值；探针函数只是要等上游完成。
   * 这类依赖以前混在 `inputs` 里（类型写占位），导致无法区分
   * 「真的要这个值」和「只是等它」。现在分开表达。
   */
  readonly deps?: readonly string[];
  readonly outputs: Record<string, z.ZodType>;
}

interface Triggerable {
  readonly when?: Cond;
}

export interface RequestNode extends CommonNode {
  readonly kind: "request";
  readonly from: Record<string, string>;
  readonly body: z.ZodType;
}

export type FnImpl<Ctx, In extends Record<string, unknown>, Out extends Record<string, unknown>> = (
  input: In,
  ctx: Ctx,
) => Promise<Result<Out, NodeFailure>>;

export interface FunctionNode<Ctx = unknown> extends CommonNode, Triggerable {
  readonly kind: "function";
  readonly impl?: FnImpl<Ctx, Record<string, unknown>, Record<string, unknown>>;
  readonly fn?: string;
  /** 函数参数 ← world 字段 */
  readonly from?: Record<string, string>;
  /** 函数参数 ← 字面量常量（配置值）；运行期优先于 from */
  readonly literal?: Record<string, unknown>;
  /** 额外输出目标 */
  readonly to?: Record<string, string>;
}

export interface PromptNode extends CommonNode, Triggerable {
  readonly kind: "prompt";
  readonly template: string;
}

/**
 * llm 节点的可调参数（全部来自 YAML / 编辑器的 `slots`）。
 *
 * 每一项都是**可选覆盖** —— 不填就用 `profile` 对应档位的默认值。
 * 这样「改一个节点的重试次数」不需要动代码。
 */
export interface LlmSlots {
  readonly profile: string;
  /** 主模型（覆盖 profile）。 */
  readonly model?: string;
  /** 备用模型（覆盖 profile）。 */
  readonly fallbackModel?: string;
  readonly maxAttempts?: number;
  readonly backoffMs?: readonly number[];
}

export interface LlmNode extends CommonNode, Triggerable {
  readonly kind: "llm";
  readonly mode: "text" | "object";
  /** object 模式的输出结构（模型看到的工具参数）。 */
  readonly schema?: z.ZodType;
  /**
   * system / user 提示词各自取自哪个字段。
   *
   * **不做拼接** —— 拼装是 prompt 节点的职责，这里只引用字段。
   */
  readonly from: {
    readonly system_prompt?: string;
    readonly user_prompt: string;
  };
  readonly slots: LlmSlots;
  readonly rename?: Record<string, string>;
}

export interface OutputNode extends CommonNode, Triggerable {
  readonly kind: "output";
  readonly from: Record<string, string>;
}

/**
 * 赋值节点的运行期形态。
 *
 * `to` 的每一项是「目标字段 → 值来源」：
 *   - `from` 非空：读这个 world 字段
 *   - `literal` 有值：直接用这个常量
 *
 * materialize 已经把 YAML 里的两种写法归一化成这两个字段之一。
 */
export interface AssignNode extends CommonNode, Triggerable {
  readonly kind: "assign";
  /** 目标字段 → 源字段（读它的值）。 */
  readonly from: Record<string, string>;
  /** 目标字段 → 常量值。 */
  readonly literal: Record<string, unknown>;
  /**
   * 目标字段 → **已编译好的求值函数**（`n = len(docs)` 这类）。
   *
   * ## 为什么是函数而不是 AST
   *
   * AST 求值器（`evalValue`）在 **dsl 包**里，而 engine 不能依赖 dsl
   * （否则 dsl ↔ engine 成环）。所以由 `materialize` 的调用方把
   * 「AST → 求值函数」的编译器注入进来，绑定阶段闭包进去。
   *
   * 这样 engine 保持与语法无关：它只知道「调这个函数拿值」。
   */
  readonly evalExpr?: Record<string, (read: (field: string) => unknown) => unknown>;
}

/**
 * 失败节点：被触发时**主动让整条 flow 失败**。
 *
 * ## 为什么需要它
 *
 * 有些「不该继续」的判断是确定性的、且不属于正常业务输出：
 *
 *   - 质检没过 → 这次生成的话术不可用，应该重跑（`retryable`）
 *   - 契约被破坏 / 上游数据自相矛盾 → 重跑也没用，直接报错（`critical`）
 *
 * 用 function 节点硬编码这些语义会有两个问题：失败种类写死在代码里、
 * 节点图上看不出「这里会失败」。做成独立节点类型后，策略作者在 YAML 里
 * 就能声明「满足这个条件就失败，且失败方式是什么」。
 *
 * `critical` 与 `retryable` 的区别只在任务层：前者直接 500，
 * 后者丢弃本次结果重新排队（预算见 `docs/TASKS.md`）。
 */
export interface FailNode extends CommonNode, Triggerable {
  readonly kind: "fail";
  readonly failure: "critical" | "retryable";
  /** 失败时对外展示的原因。支持从输入字段插值，见 materialize 的实现。 */
  readonly message: string;
  /** 可选：把某个输入字段的内容拼进错误信息（如质检问题列表） */
  readonly detailFrom?: string;
}

export type AnyNode<Ctx = unknown> =
  | RequestNode
  | FunctionNode<Ctx>
  | PromptNode
  | LlmNode
  | OutputNode
  | AssignNode
  | FailNode;

/**
 * LLM 调用的失败信息。
 *
 * `retryable` 决定这一层之上怎么处理：
 *   true  → 节点返回 retry 失败 → 整条 flow 从头重跑（任务重投队列）
 *   false → 节点返回 fatal 失败 → 直接 500
 *
 * 判定在 `api.ts`（那里知道 HTTP 状态码与失败类型），这里只承载结果 ——
 * 节点不重复解析状态码。
 */
export interface LlmCallError {
  readonly message: string;
  readonly retryable: boolean;
}

export interface BindDeps<Ctx> {
  readonly ctx: Ctx;
  readonly callLlm: (req: {
    readonly profile: string;
    /** 节点级主模型覆盖（不填用档位默认）。 */
    readonly model?: string;
    readonly system?: string;
    readonly user: string;
    readonly mode: "text" | "object";
    readonly schema?: z.ZodType;
    readonly maxAttempts?: number;
    readonly backoffMs?: readonly number[];
    readonly fallbackModel?: string;
  }) => Promise<Result<{ value: unknown; raw?: string }, LlmCallError>>;
  readonly renderPrompt: (node: PromptNode, input: Record<string, unknown>) => string;
  readonly setCurrentNode?: (id: string) => void;
  /**
   * 模型返回的**原始对象**（未经 rename 重排）。
   *
   * 用于诊断：verify 工具定义里的字段顺序是否影响了模型的生成顺序。
   * 只在 object 模式下调用。
   */
  readonly reportRawOutput?: (
    nodeId: string,
    raw: Record<string, unknown>,
    rawText?: string,
  ) => void;
  readonly body?: Record<string, unknown>;
  readonly onNodeEvent?: (e: import("./dispatch.js").DispatchEvent) => void;
}

export function bindNode<Ctx>(
  node: AnyNode<Ctx>,
  deps: BindDeps<Ctx>,
): Result<NodeDef<Ctx>, InvariantError> {
  if (node.kind === NodeKind.Llm) {
    if (node.mode === "object" && !node.schema) {
      return err(`llm 节点 ${node.id} 是 object 模式但没有 schema`);
    }
    if (node.mode === "text" && node.schema) {
      return err(`llm 节点 ${node.id} 是 text 模式，不该有 schema（会被忽略）`);
    }
    /* text 模式的输出字段由 `to.text` 或默认 `<id>.text` 决定，不需要单独声明 */
  }

  const run: NodeDef<Ctx>["run"] = async (input, ctx) => {
    switch (node.kind) {
      case "request":
        return runRequest(node, deps);

      case "function":
        return runFunction(node, input, ctx);

      case "prompt": {
        const keys = Object.keys(node.outputs);
        if (keys.length === 0) {
          return err(fatalFailure(`prompt 节点 ${node.id} 没有声明 outputs`));
        }
        if (keys.length > 1) {
          return err(
            fatalFailure(
              `prompt 节点 ${node.id} 声明了 ${keys.length} 个输出字段（${keys.join(", ")}），` +
                `但一次渲染只能产出一段文本。请只声明一个，或用 function 节点拆分。`,
            ),
          );
        }
        return ok({ [keys[0]!]: deps.renderPrompt(node, input) });
      }

      case "llm":
        return runLlm(node, input, deps);

      case "output":
        return runOutput(node, input);

      case "assign":
        return runAssign(node, input);

      case "fail":
        return runFail(node, input);
    }
  };

  return ok({
    id: node.id,
    kind: node.kind,
    ...(node.name ? { name: node.name } : {}),
    inputs: node.inputs,
    ...(node.deps && node.deps.length > 0 ? { deps: node.deps } : {}),
    outputs: node.outputs,
    ...("when" in node && node.when ? { when: node.when } : {}),
    run,
  });
}

export function bindNodes<Ctx>(
  nodes: readonly AnyNode<Ctx>[],
  deps: BindDeps<Ctx>,
): Result<NodeDef<Ctx>[], InvariantError> {
  const out: NodeDef<Ctx>[] = [];
  for (const n of nodes) {
    const r = bindNode(n, deps);
    if (r.isErr()) return err(r.error);
    out.push(r.value);
  }
  return ok(out);
}

async function runFunction<Ctx>(
  node: FunctionNode<Ctx>,
  input: Record<string, unknown>,
  ctx: Ctx,
): Promise<Result<Record<string, unknown>, NodeFailure>> {
  if (node.impl) return node.impl(input, ctx);

  if (!node.fn) {
    return err(fatalFailure(`function 节点 ${node.id} 既没有 impl 也没有 fn`));
  }

  const specR = getFunction(node.fn);
  if (specR.isErr()) {
    return err(
      fatalFailure(`function 节点 ${node.id} 引用的函数 ${node.fn} 未注册`),
    );
  }
  const spec = specR.value;

  /*
   * 组装实参：**函数声明的每个参数都必有一个值**，优先级：
   *
   *   1. literal 有该参数 → 用常量（配置值）
   *   2. from 映射了该参数 → 读对应 world 字段（读不到即 null）
   *   3. 都没有 → null
   *
   * 也就是「`key: null` ≡ 不传 key」，缺省一律填 null，与类型层（全部 nullish）
   * 一致。函数实现自行处理 null，不需要再造一套「必填/可选」判定。
   */
  const args: Record<string, unknown> = {};
  for (const param of Object.keys(spec.inputs)) {
    if (node.literal && param in node.literal) {
      args[param] = node.literal[param];
      continue;
    }
    const field = node.from?.[param];
    args[param] = field === undefined ? null : (input[field] ?? null);
  }

  const r = await spec.impl(args, ctx);
  if (r.isErr()) return r;

  /*
   * 输出映射：函数输出的键 → 写入的 world 字段。
   *
   * `to` 显式声明时用它；否则默认 `<节点id>.<输出键>`（与 materialize 一致）。
   * **不做名字猜测** —— 曾按 `writes` 的后缀去匹配，结果是
   * `teacherId` 被写到 `input.stuId` 上（顺序错位），
   * 下游按 `input.teacherId` 取值永远拿到 undefined，`when` 静默失效。
   */
  const outBind =
    node.to ??
    Object.fromEntries(Object.keys(spec.outputs).map((k) => [k, `${node.id}.${k}`] as const));

  const specOuts = Object.keys(spec.outputs);
  const mapped: Record<string, unknown> = {};

  for (const key of specOuts) {
    const target = outBind[key];
    if (!target) {
      return err(
        fatalFailure(
          `函数 ${node.fn} 的输出 ${key} 没有映射到任何字段（节点 ${node.id}）`,
        ),
      );
    }
    mapped[target] = r.value[key];
  }

  return ok(mapped);
}

function runRequest<Ctx>(
  node: RequestNode,
  deps: BindDeps<Ctx>,
): Result<Record<string, unknown>, NodeFailure> {
  const body = deps.body;
  if (!body) {
    return err(fatalFailure(`request 节点 ${node.id} 没有拿到请求体（deps.body 未提供）`));
  }

  const out: Record<string, unknown> = {};
  for (const [field, from] of Object.entries(node.from)) {
    const hit = pickFromBody(body, from);
    const schema = node.outputs[field];
    if (!schema) {
      return err(fatalFailure(`request 节点 ${node.id} 的 from 引用了未声明的字段 ${field}`));
    }
    const v = hit.hit
      ? hit.value
      : schema.safeParse(null).success
        ? null
        : body;

    const parsed = schema.safeParse(v);
    if (!parsed.success) {
      return err(
        fatalFailure(`请求体字段 ${from} 校验失败：${parsed.error.message}`),
      );
    }
    out[field] = parsed.data;
  }
  return ok(out);
}

function pickFromBody(
  body: Record<string, unknown>,
  from: string,
): { hit: true; value: unknown } | { hit: false } {
  if (from in body) return { hit: true, value: body[from] };

  if (from.includes(".")) {
    const parts = from.split(".");
    let cur: unknown = body;
    let ok = true;
    for (const p of parts) {
      if (cur === null || typeof cur !== "object" || Array.isArray(cur)) {
        ok = false;
        break;
      }
      const next = (cur as Record<string, unknown>)[p];
      if (next === undefined) {
        ok = false;
        break;
      }
      cur = next;
    }
    if (ok) return { hit: true, value: cur };
  }

  return { hit: false };
}

async function runLlm(
  node: LlmNode,
  input: Record<string, unknown>,
  deps: BindDeps<unknown>,
): Promise<Result<Record<string, unknown>, NodeFailure>> {
  const built = buildUserPrompt(node, input);
  if ("error" in built) return err(fatalFailure(built.error));
  const user = built.text;

  const sys = buildSystemPrompt(node, input);
  if ("error" in sys) return err(fatalFailure(sys.error));

  /*
   * ## 空 prompt 必须拦在这里
   *
   * 模板渲染出空串（或几乎为空）时，若照直发给模型，模型只能靠 system
   * prompt 里的示例去猜 —— 输出看起来「格式正确」，但内容与输入无关，
   * **不报错、不崩、判定全错**。
   *
   * 实测踩过：`storedToDeclared` 漏传 `templateRefs` → prompt 节点推导不出
   * inputs → 模板里的 `${input.query}` 全取不到 → user prompt 只有 1 个字符。
   * 结果是同一份数据 3 次跑出 3 种档位判定，排查时先误判成「模型不稳定」。
   *
   * 这类错误是**定义问题**，重跑不会变好 → fatal。
   */
  if (user.trim().length === 0) {
    return err(
      fatalFailure(
        `llm 节点 ${node.id} 的 user prompt 为空 —— ` +
          `模板没有渲染出任何内容。通常是因为 prompt 节点没有订阅到字段` +
          `（物化时漏传 \`templateRefs\`），或模板引用的字段全为空。`,
      ),
    );
  }

  deps.setCurrentNode?.(node.id);
  const r = await deps.callLlm({
    profile: node.slots.profile,
    ...(node.slots.model ? { model: node.slots.model } : {}),
    ...(sys.text ? { system: sys.text } : {}),
    user,
    mode: node.mode,
    ...(node.schema ? { schema: node.schema } : {}),
    ...(node.slots.maxAttempts !== undefined ? { maxAttempts: node.slots.maxAttempts } : {}),
    ...(node.slots.backoffMs ? { backoffMs: node.slots.backoffMs } : {}),
    ...(node.slots.fallbackModel ? { fallbackModel: node.slots.fallbackModel } : {}),
  });

  /*
   * LLM 失败的可重试性由错误本身决定，不能一律 fatal。
   *
   * `retry` 语义 = 放弃本次 task，整条 flow 从头再跑（任务重投队列）。
   * 适用的两类：
   *   - 429 额度/速率超限：等 30s 重试几次仍不行，说明这一波配额用完了，
   *     过一会儿再由队列重投才有意义
   *   - 输出不可用（JSON 解析失败 / schema 不符）：模型采样波动，
   *     重新跑一次大概率能过
   *
   * 其它（401/403/404、schema 配置错误）重跑也没用，仍按 fatal。
   */
  if (r.isErr()) {
    return err(r.error.retryable ? retryFailure(r.error.message) : fatalFailure(r.error.message));
  }

  if (node.mode === "text") {
    /* 输出字段已由 materialize 的 expandWrites 定为 `<id>.text`（或 to.text） */
    const field = Object.keys(node.outputs)[0];
    if (!field) return err(fatalFailure(`llm 节点 ${node.id} 没有输出字段`));
    /* r.value 是 `{ value, raw? }` 信封 —— 文本在 .value 里 */
    return ok({ [field]: String(r.value.value ?? "") });
  }

  const raw = r.value.value as Record<string, unknown>;
  deps.reportRawOutput?.(node.id, raw, r.value.raw);
  const mapped: Record<string, unknown> = {};
  if (node.rename) {
    for (const [from, to] of Object.entries(node.rename)) {
      if (raw[from] !== undefined) mapped[to] = raw[from];
    }
  } else {
    for (const [k, v] of Object.entries(raw)) if (v !== undefined) mapped[k] = v;
  }
  return ok(mapped);
}

/**
 * system 提示词：直接取 `from.system_prompt` 指向的字段。
 *
 * **不做拼接** —— 多段 system 的拼装是 prompt 节点的职责。
 * 这样「同一段提示词」只有一个产生路径，trace 里也能看出它来自哪个节点。
 */
function buildSystemPrompt(
  node: LlmNode,
  input: Record<string, unknown>,
): { text?: string } | { error: string } {
  if (!node.from.system_prompt) return { text: undefined };

  if (!(node.from.system_prompt in node.inputs)) {
    return {
      error: `llm 节点 ${node.id} 的 system_prompt 引用了未声明的输入字段：${node.from.system_prompt}`,
    };
  }
  const v = input[node.from.system_prompt];
  return typeof v === "string" && v.trim().length > 0 ? { text: v } : { text: undefined };
}

/** user 提示词：直接取 `from.user_prompt` 指向的字段（同样不拼接）。 */
function buildUserPrompt(
  node: LlmNode,
  input: Record<string, unknown>,
): { text: string } | { error: string } {
  if (!(node.from.user_prompt in node.inputs)) {
    return {
      error: `llm 节点 ${node.id} 的 user_prompt 引用了未声明的输入字段：${node.from.user_prompt}`,
    };
  }
  const v = input[node.from.user_prompt];
  if (typeof v !== "string") {
    return { error: `llm 节点 ${node.id} 的 user_prompt 字段 ${node.from.user_prompt} 不是字符串` };
  }
  return { text: v };
}


/**
 * 执行失败节点：**总是返回 err** —— 能跑到这里就说明失败条件成立。
 *
 * 失败种类由节点声明决定：
 *   - `critical`  → 整条 flow 终止，对外 500
 *   - `retryable` → 丢弃本次结果，队列重新消费（预算耗尽后 500）
 *
 * `detailFrom` 指向某个输入字段时，会把它的内容拼进错误信息，
 * 典型用法是把质检问题列表挂上去，排查时能直接看到哪里不合格。
 */
function runFail(
  node: FailNode,
  input: Record<string, unknown>,
): Result<Record<string, unknown>, NodeFailure> {
  const parts = [node.message];

  if (node.detailFrom) {
    const detail = input[node.detailFrom];
    if (typeof detail === "string" && detail.trim()) {
      parts.push(detail.trim());
    } else if (Array.isArray(detail) && detail.length > 0) {
      /*
       * 数组元素常是对象（如质检问题 `{type, quote, problem}`）。
       * 直接 String(x) 会得到 `[object Object]` —— 排查时等于什么都没说，
       * 所以对象元素按它的值逐行展开。
       */
      parts.push(detail.map((x) => `  - ${describeDetail(x)}`).join("\n"));
    }
  }

  const message = parts.join("\n");
  return err(node.failure === "retryable" ? retryFailure(message) : fatalFailure(message));
}

/**
 * 把 `detailFrom` 里的一条明细渲染成一行。
 *
 * 数字/布尔/字符串直接转；对象取其值拼成 `k：v`（跳过空值），
 * 这样质检问题会显示成「事实性｜原句｜哪里不对」而不是 `[object Object]`。
 */
function describeDetail(x: unknown): string {
  if (x === null || typeof x !== "object") return String(x);
  if (Array.isArray(x)) return x.map(describeDetail).join(" / ");
  return Object.entries(x as Record<string, unknown>)
    .filter(([, v]) => v !== null && v !== undefined && String(v).trim() !== "")
    .map(([k, v]) => `${k}：${describeDetail(v)}`)
    .join("｜");
}

function runOutput(
  node: OutputNode,
  input: Record<string, unknown>,
): Result<Record<string, unknown>, NodeFailure> {
  const out: Record<string, unknown> = {};

  for (const [responseKey, schema] of Object.entries(node.outputs)) {
    const source = node.from[responseKey];
    if (source === undefined) {
      return err(fatalFailure(`output 节点 ${node.id} 没有为响应键 ${responseKey} 指定来源字段`));
    }

    const v = input[source];
    if (v === undefined) {
      if (schema.safeParse(undefined).success) continue;
      return err(fatalFailure(`output 节点 ${node.id} 缺少输入 ${source}`));
    }

    const parsed = schema.safeParse(v);
    if (!parsed.success) {
      return err(
        fatalFailure(`output 节点 ${node.id} 的 ${source} 类型不符：${parsed.error.message}`),
      );
    }
    out[responseKey] = parsed.data;
  }

  return ok(out);
}

/**
 * 赋值节点：把字段或常量写进目标字段。
 *
 * ## 为什么不做类型校验
 *
 * 类型在**编译期**已经校验过（materialize 用目标字段的 `toZod` 跑
 * `safeParse(字面量)`，不符就编译失败）。运行期再校验一次没有意义 ——
 * 常量已经过编译期证明，字段引用的值由上游节点自己的产出校验保证。
 *
 * 这里只做一件事：把值放进输出，缺失的值按 nullish 语义补 null。
 */
function runAssign(
  node: AssignNode,
  input: Record<string, unknown>,
): Result<Record<string, unknown>, NodeFailure> {
  const out: Record<string, unknown> = {};

  for (const target of Object.keys(node.outputs)) {
    /* 表达式赋值：`n = len(docs)` —— 调闭包求值 */
    const ev = node.evalExpr?.[target];
    if (ev) {
      out[target] = ev((f) => input[f]);
      continue;
    }
    if (target in node.literal) {
      out[target] = node.literal[target];
      continue;
    }
    const source = node.from[target];
    if (source === undefined) {
      return err(fatalFailure(`assign 节点 ${node.id} 没有为 ${target} 指定值来源`));
    }
    const v = input[source];
    if (v === undefined) {
      /* 上游没产出 —— 目标类型可空就补 null，否则是真错误 */
      const schema = node.outputs[target];
      if (schema?.safeParse(null).success) {
        out[target] = null;
        continue;
      }
      return err(fatalFailure(`assign 节点 ${node.id} 缺少输入 ${source}`));
    }
    out[target] = v;
  }

  return ok(out);
}
