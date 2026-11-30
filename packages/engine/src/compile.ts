/**
 * 编译期：把节点声明编译成「字段类型表 + 生产者/消费者表」，并做断言。
 *
 * 三条断言（不通过就拒绝发布）：
 *   1. 同一字段的所有生产者，类型必须**完全相等**（不做子类型放宽）
 *   2. 同一字段的多个生产者，`when` 必须**两两互斥**（不会抢着写）
 *   3. 字段被必需消费时，生产者的 `when` 必须**覆盖完整**（不会漏值）
 *
 * 改这里的断言等于改「什么算合法策略」，务必同步更新 flows/*.yaml 的注释。
 */

import { NodeKind } from "@silvermelon233/cflows-schema";
import { err, ok, type Result } from "neverthrow";
import { z } from "zod";
import { safeJsonSchema } from "@silvermelon233/cflows-schema";
import { fromJsonSchema, toZod, type FieldType } from "@silvermelon233/cflows-schema";
import { resolveFieldRef } from "@silvermelon233/cflows-schema";
import {
  typeAtPath,
  UNRESOLVED,
  sameShape,
  ignoreNullishField,
  canonicalField,
  fieldKindName,
} from "@silvermelon233/cflows-schema";

export type { Cond, Literal } from "@silvermelon233/cflows-schema";
import { checkCond } from "@silvermelon233/cflows-schema";
import {
  opDef,
  otherFieldOf,
  otherNonNullOf,
  leftFieldOf,
  type Cond,
  type Literal,
  type OpName,
} from "@silvermelon233/cflows-schema";

export function oneOf(field: string, values: readonly Literal[]): Cond {
  return { field, op: "elementOf", values };
}

/** 「取值不在这些值里」= `not(elementOf(...))` —— 没有 not_in 算子，见 cond.ts。 */
export function noneOf(field: string, values: readonly Literal[]): Cond {
  return { not: { field, op: "elementOf", values } };
}

/**
 * 节点声明里的类型引用。
 *
 * ## 为什么允许 zod
 *
 * 引擎**内部**（编译产物的字段表、类型比对、覆盖率证明）统一用 FieldType ——
 * 它是引擎自己的类型语言：结构简单、可序列化、能表达 map、能带 nullish。
 *
 * 但节点声明这个**边界**保留对 zod 的兼容：手写节点（测试、内联定义）
 * 直接写 `z.string()` 更自然。归一化在进入编译时做一次（`toField`），
 * 之后全程只谈 FieldType。
 */
export type SchemaRef = FieldType | z.ZodType;

export type FieldMap = Readonly<Record<string, SchemaRef>>;

/**
 * 把一个类型引用归一化成 FieldType。
 *
 * FieldType 自带 `kind` 字面量判别；zod schema 经 JSON Schema 转换。
 * 转不成（联合类型、`z.any()`）返回 null —— 表达不了结构，也就无从比对。
 */
export function toField(ref: SchemaRef): FieldType | null {
  if (
    typeof ref === "object" &&
    ref !== null &&
    typeof (ref as { kind?: unknown }).kind === "string" &&
    !("_zod" in (ref as object))
  ) {
    return ref as FieldType;
  }
  try {
    return fromJsonSchema(safeJsonSchema(ref as z.ZodType).unwrapOr(undefined as never) as unknown);
  } catch {
    return null;
  }
}

/**
 * 节点失败的三种语义。
 *
 * - `fatal`：不可恢复，整条 flow 立即终止，调用方拿到 500。
 *             参数错误、契约不符、代码 bug 都属于这一类。**默认值**。
 * - `retry`：**可恢复**，放弃当前 task，让队列重投，整条 flow 从头再跑。
 *             用于「模型产出自相矛盾」「证据与事实冲突」这类
 *             重新采样大概率能过的场景。重试预算耗尽后退化为 fatal。
 * - `soft` ：非致命，该字段不产出，依赖它的下游跳过，整体仍算成功。
 *             用于「取数失败就用默认值/省略这段」的可选资料。
 *
 * ## 为什么 fatal 是默认，而不是三选一
 *
 * 失败必须**显式**声明才可恢复。因为「以为能重试，其实重试也没用」比
 * 「该重试却没重试」危险得多 —— 后者只是这次失败，前者会把一次纯浪费的
 * 重试放大成 N 次调用。
 *
 * 所以 `err({ message })`（不写 kind）一律按 fatal 处理。想重试就必须写
 * `err(retryFailure("..."))`，这个「多打几个字」的动作本身就是一次自觉确认。
 *
 * ## 类型如何保证「必须手动构造」
 *
 * `retry` / `soft` 的接口各带一个**私有 brand 符号**（`RETRY` / `SOFT`），
 * 只有工厂函数能产出带 brand 的对象。手写 `{ message, kind: "retry" }`
 * 会因为缺少 brand 属性而编译失败：
 *
 *     err({ message: "x", kind: "retry" })           // ✗ 缺少 [RETRY]
 *     err(retryFailure("x"))                         // ✓
 *     err({ message: "x" })                          // ✓ 等价于 fatal
 *
 * brand 是 `declare const ... unique symbol`，没有运行期开销，也不会出现在
 * 序列化结果里。
 */
/*
 * 真正的 symbol 常量（不是 `declare`）：计算属性 `[RETRY]: true` 在运行期
 * 会求值，用 `declare` 会抛 ReferenceError。symbol 不出现在 JSON 里，
 * 因此不影响序列化。
 */
const RETRY: unique symbol = Symbol("retry");
const SOFT: unique symbol = Symbol("soft");
export type FailureKind = "fatal" | "retry" | "soft";

/** 不写 `kind` 即为 fatal。 */
export interface FatalFailure {
  readonly message: string;
  readonly kind?: undefined;
}

export interface RetryFailure {
  readonly message: string;
  readonly kind: "retry";
  readonly [RETRY]: true;
}

export interface SoftFailure {
  readonly message: string;
  readonly kind: "soft";
  readonly [SOFT]: true;
}

export type NodeFailure = FatalFailure | RetryFailure | SoftFailure;

export function fatalFailure(message: string): FatalFailure {
  return { message };
}

export function retryFailure(message: string): RetryFailure {
  return { message, kind: "retry", [RETRY]: true };
}

export function softFailure(message: string): SoftFailure {
  return { message, kind: "soft", [SOFT]: true };
}

/** 唯一的 kind 读取入口。缺席即 fatal。 */
export function failureKind(f: NodeFailure): FailureKind {
  return f.kind ?? "fatal";
}

export interface NodeDef<Ctx = unknown> {
  readonly id: string;
  readonly kind?: string;
  readonly inputs: FieldMap;
  /** 只等它产出、**不参与类型校验**的字段（纯依赖边）。 */
  readonly deps?: readonly string[];
  readonly outputs: FieldMap;
  readonly when?: Cond;
  readonly priority?: number;
  readonly run: (
    input: Record<string, unknown>,
    ctx: Ctx,
  ) => Promise<Result<Record<string, unknown>, NodeFailure>>;
}

export interface FlowDef<Ctx = unknown> {
  readonly id: string;
  readonly seeds: FieldMap;
  readonly nodes: readonly NodeDef<Ctx>[];
  readonly exposes: readonly string[];
  readonly requiredOutputs?: readonly string[];
  /**
   * **权威字段类型表**（`flow.fieldTypes`，checker 不动点推导的结果）。
   *
   * ## 为什么需要
   *
   * 没有它时，`compileFlow` 只能从节点自己的 `outputs` zod schema 反推
   * 类型 —— 那是**第二套**判定，与 `TypeEnv` 各自演进，迟早漂移。
   *
   * 有它时，`compileFlow` 直接用这份表建 `table` 并**跳过**自带的
   * `type-mismatch` 比对：冲突已经在 `TypeEnv.declare()` 那一处报过了，
   * 这里再报一遍就是重复。
   *
   * 不传时（测试手写节点 / 直接构造 FlowDef）退化成原有行为：
   * 从 `outputs` 反推 + 自己做一致性检查。这样底层 API 仍能独立工作，
   * 手写节点也仍有保护。
   */
  readonly fieldTypes?: ReadonlyMap<string, FieldType>;
}

export interface CompiledFlow<Ctx = unknown> {
  readonly id: string;
  /**
   * 编译产物的字段类型表 —— **统一用 FieldType**。
   *
   * 下游（覆盖率证明、派发、看板）都从这张表读类型，不再各自内省 zod
   * （`_zod.def.type` 那种写法既难读又随 zod 版本变）。
   */
  readonly table: Readonly<Record<string, FieldType>>;
  readonly producers: ReadonlyMap<string, readonly NodeDef<Ctx>[]>;
  readonly consumers: ReadonlyMap<string, readonly NodeDef<Ctx>[]>;
  readonly nodes: readonly NodeDef<Ctx>[];
  readonly exposes: readonly string[];
  readonly requiredOutputs: readonly string[];
  readonly deps: ReadonlyMap<string, ReadonlySet<string>>;
}

export interface CompileError {
  readonly flowId: string;
  readonly issues: readonly CompileIssue[];
}

export type CompileIssue =
  | {
      readonly kind: "type-mismatch";
      readonly field: string;
      readonly variants: readonly { readonly node: string; readonly schema: string }[];
    }
  | {
      readonly kind: "overlap";
      readonly field: string;
      readonly a: string;
      readonly b: string;
      readonly witness: string;
    }
  | { readonly kind: "missing-when"; readonly field: string; readonly node: string }
  | {
      readonly kind: "not-exhaustive";
      readonly field: string;
      readonly uncovered: string;
      readonly nodes: readonly string[];
    }
  | {
      readonly kind: "operator-wrong-type";
      readonly node: string;
      readonly op: string;
      readonly field: string;
      readonly actual: string;
      readonly allowed: readonly string[];
    }
  | {
      readonly kind: "useless-null-compare";
      readonly node: string;
      readonly field: string;
      readonly op: string;
      readonly actual: string;
    }
  | {
      readonly kind: "null-unguarded";
      readonly node: string;
      readonly field: string;
      readonly op: string;
    }
  | {
      readonly kind: "literal-out-of-domain";
      readonly node: string;
      readonly field: string;
      readonly literal: string;
      readonly allowed: readonly string[];
    }
  | {
      readonly kind: "unknown-field";
      readonly node: string;
      readonly field: string;
      readonly suggestion?: string;
    }
  | {
      readonly kind: "input-schema-mismatch";
      readonly node: string;
      readonly field: string;
      readonly expected: string;
      readonly actual: string;
    }
  | {
      readonly kind: "undeclared-when-field";
      readonly node: string;
      readonly field: string;
    }
  | {
      readonly kind: "invalid-field-path";
      readonly node: string;
      readonly field: string;
      readonly at: string;
      readonly actualType: string;
    }
  | {
      readonly kind: "unreachable-required";
      readonly field: string;
      readonly nodes: readonly string[];
      readonly gap?: string;
    }
  | { readonly kind: "cycle"; readonly path: readonly string[] }
  /**
   * **自环**：节点读的字段正是它自己写的。
   *
   * 与 `cycle` 分开是因为报错完全不同：自环不是「A 等 B」，而是
   * 「这一条语句等它自己」—— 用户看到 `node: llmX / missing: x`
   * 根本想不到是自己引用了自己。
   */
  | { readonly kind: "self-cycle"; readonly node: string; readonly field: string }
  | { readonly kind: "unknown-expose"; readonly field: string };

export function describeCompileError(e: CompileError): string {
  const lines = e.issues.map((i) => {
    switch (i.kind) {
      case "type-mismatch":
        return [
          `字段类型不一致：${i.field}`,
          ...i.variants.map((v) => `    ${v.node} 声明为 ${v.schema}`),
          `    → 同一字段在全 flow 只能有一个类型。抽一个共享 schema 常量复用。`,
        ].join("\n");

      case "overlap":
        return [
          `互斥失败：${i.field}`,
          `    ${i.a} 与 ${i.b} 的 when 可能同时为真（如 ${i.witness}）`,
          `    → 两者会抢着写同一字段。把条件改成互不相交，或让其中一个写别的字段。`,
        ].join("\n");

      case "missing-when":
        return [
          `缺少 when：${i.node} 产出 ${i.field}，但还有个生产者，它自己却没写 when`,
          `    → 没写 when 等于「我永远该跑」，必然与别人冲突。`,
        ].join("\n");

      case "not-exhaustive":
        return [
          `条件没覆盖全部情况：${i.field}`,
          `    ${i.nodes.join(" / ")} 的 when 并起来漏了 ${i.uncovered}`,
          `    → 这些取值下没有任何节点产出该字段，下游会永远等不到。`,
        ].join("\n");

      case "unknown-field":
        return [
          `未知字段：${i.node} 需要 ${i.field}，但没有任何节点产出它`,
          i.suggestion ? `    → 是不是把 ${i.suggestion} 写错了？` : `    → 检查字段名，或补一个生产者。`,
        ].join("\n");

      case "input-schema-mismatch":
        return [
          `读取类型不符：${i.node} 读 ${i.field} 时声明为 ${i.actual}，但字段表里是 ${i.expected}`,
          `    → 消费者对类型的理解和生产者不一致，读到的值可能不是它以为的形状。`,
        ].join("\n");

      case "operator-wrong-type":
        return [
          `算子类型不适用：${i.node} 的条件里用 ${i.op} 检查 ${i.field}`,
          `    该字段是 ${i.actual}，但 ${i.op} 只接受 ${i.allowed.join(" / ")}`,
          `    → 用错算子不会报错，而是**恒为假**（永远走另一个分支）。`,
          i.op === "elementOf"
            ? `    → in 是「元素 ∈ 集合」：左侧写元素（标量字段），右侧写集合（字面量元组）。\n` +
              `      要判断数组字段包含某值，用 contains（或 not (... contains ...)）。`
            : `    → contains 是「集合字段包含元素」：只用于 array 字段。\n` +
              `      要判断标量字段的取值属于一组值，用 in。`,
        ].join("\n");

      case "useless-null-compare":
        return [
          `对非空字段做 null 比较：${i.node} 的条件里写 ${i.field} ${i.op === "eq" ? "==" : "!="} null`,
          `    ${i.field} 的类型是 ${i.actual}，**不可能是 null**，所以这个比较恒为${i.op === "eq" ? "假" : "真"}。`,
          `    → 那个分支永远不会${i.op === "eq" ? "命中" : "被排除"}，删掉它。`,
          `    → 如果确实可能没有值，把字段类型改成可空（加 ?）。`,
        ].join("\n");

      case "null-unguarded":
        return [
          `可空字段参与有序比较但未排除 null：${i.node} 的条件里用 ${i.op} 比较 ${i.field}`,
          `    ${i.field} 是可空的，\`null ${i.op === "gt" || i.op === "gte" ? ">" : "<"} 数值\` 没有业务含义。`,
          `    → 显式排除 null，把「为 null 时怎样」写清楚：`,
          `        if ${i.field} != null and ${i.field} ${i.op === "gt" ? ">" : i.op === "gte" ? ">=" : i.op === "lt" ? "<" : "<="} ...:`,
          `    → 或者让上游保证它非空（去掉类型的 ?）。`,
        ].join("\n");

      case "literal-out-of-domain":
        return [
          `条件引用了值域外的值：${i.node} 的 when 里 ${i.field} 比较了 ${JSON.stringify(i.literal)}`,
          `    该字段只能是：${i.allowed.join(" / ")}`,
          `    → 这个条件恒为真或恒为假，等于没写；而且会让互斥证明漏掉它。`,
        ].join("\n");

      case "undeclared-when-field":
        return [
          `when 字段未声明为输入：${i.node} 的 when 引用了 ${i.field}，但它不在 inputs 里`,
          `    → 节点只订阅 inputs，该字段变化时不会唤醒它，条件会被过早求值并永久判假。`,
          `    → 把 ${i.field} 加进 ${i.node} 的 inputs。`,
        ].join("\n");

      case "unreachable-required":
        return [
          `必需响应字段无法保证产出：${i.field}`,
          `    生产者：${i.nodes.join(", ") || "（无）"}`,
          i.gap ? `    覆盖不到的取值：${i.gap}` : "",
          `    → 这些取值下没有任何节点产出该字段，运行时会静默返回空对象。`,
          `    → 补一个兜底分支（如 default 的 not_in），或把该字段从 requiredOutputs 移除。`,
        ]
          .filter(Boolean)
          .join("\n");

      case "cycle":
        return [
          `依赖成环：${i.path.join(" → ")}`,
          `    → 这些节点互相等对方产出，永远启动不了。`,
        ].join("\n");

      case "self-cycle":
        return [
          `节点 ${i.node} 引用了它自己产出的字段：${i.field}`,
          `    → 这等于「等自己先算完再算自己」，永远启动不了。`,
          `      把右侧的 ${i.field} 换成别的字段，或先赋值到一个新字段再用。`,
        ].join("\n");

      case "unknown-expose":
        return `暴露了不存在的字段：${i.field}`;
    }
  });

  return [`flow ${e.flowId} 编译失败（${e.issues.length} 个问题）：`, ...lines].join("\n\n");
}

export function compileFlow<Ctx = unknown>(
  flow: FlowDef<Ctx>,
): Result<CompiledFlow<Ctx>, CompileError> {
  const issues: CompileIssue[] = [];

  /*
   * 字段表**统一用 FieldType**。节点声明里的 zod（手写节点 / 测试）在
   * 进入编译时一次性归一化（`toField`），之后全程只谈 FieldType。
   */
  const table = new Map<string, FieldType>();
  const producers = new Map<string, NodeDef<Ctx>[]>();
  const consumers = new Map<string, NodeDef<Ctx>[]>();

  /*
   * 有权威类型表时**以它为准**（单一事实来源）。
   * 否则从 seeds + 各节点 outputs 反推（底层 API 独立可用）。
   */
  const authoritative = flow.fieldTypes;
  if (authoritative) {
    for (const [field, t] of authoritative) table.set(field, t);
  }

  for (const [field, ref] of Object.entries(flow.seeds)) {
    const t = toField(ref);
    if (t && !table.has(field)) table.set(field, t);
  }
  for (const node of flow.nodes) {
    for (const [field, ref] of Object.entries(node.outputs)) {
      const bucket = producers.get(field) ?? [];
      bucket.push(node);
      producers.set(field, bucket);
      if (authoritative) continue; /* 类型已由权威表给出 */
      const t = toField(ref);
      if (t && !table.has(field)) table.set(field, t);
    }
    for (const field of Object.keys(node.inputs)) {
      const bucket = consumers.get(field) ?? [];
      bucket.push(node);
      consumers.set(field, bucket);
    }
  }

  for (const [field] of Object.entries(flow.seeds)) {
    if (producers.has(field)) {
      issues.push({ kind: "missing-when", field, node: producers.get(field)![0]!.id });
    }
  }

  /*
   * 类型一致性：**有权威类型表时不再自己比对**。
   *
   * 冲突已经在 `TypeEnv.declare()`（checker 的不动点推导内部）报过了 ——
   * 那才是唯一判定处。这里再比一遍等于维护第二套规则，两边迟早不一致。
   *
   * 只有「没有权威表」的调用路径（直接构造 FlowDef / 测试手写节点）
   * 才走这段兜底，否则那些用例就失去了类型保护。
   */
  if (!authoritative) {
    for (const [field, nodes] of producers) {
      if (nodes.length <= 1) continue;
      const variants = nodes.map((n) => {
        const t = toField(n.outputs[field]!);
        /* 报错给人看：用可读类型名（`str` / `object{x: float}`），不是 JSON */
        return { node: n.id, schema: t ? fieldKindName(t) : "unknown" };
      });
      const uniq = new Set(variants.map((v) => v.schema));
      if (uniq.size > 1) {
        issues.push({ kind: "type-mismatch", field, variants });
      }
    }
  }

  for (const [field, nodes] of producers) {
    if (nodes.length <= 1) continue;

    const withoutWhen = nodes.filter((n) => !n.when);
    for (const n of withoutWhen) {
      issues.push({ kind: "missing-when", field, node: n.id });
    }
    if (withoutWhen.length > 0) continue;

    /*
     * 互斥性与覆盖完整性**不在这里查**。
     *
     * 这里曾是手写采样（findOverlap / findGap），有三个正确性漏洞：
     *   1. 逐字段独立判断，跨字段联合条件会误判
     *   2. 非 enum 字段直接跳过
     *   3. 只采样条件里出现过的字面量
     *
     * 现在统一交给发布期的 z3 证明（`coverage.ts` 的
     * `proveMutualExclusion` / `proveExhaustive`，见 run-stored.ts）。
     * compileFlow 是同步的，而 z3 是异步的 —— 两者分层：
     *
     *   compileFlow      同步结构检查（类型一致、缺 when、字段可达性）
     *   发布期证明        异步 SMT（互斥性、覆盖完整性、响应可达性）
     */
  }

  const allFields = [...table.keys()];
  for (const node of flow.nodes) {
    for (const [field, ref] of Object.entries(node.inputs)) {
      /*
       * 解析一条输入引用：字段可能是**完整路径**（`feedback.context.query`），
       * 而字段表里只有生产者声明的根字段（`feedback.context`）。
       *
       * 所以按「最长前缀匹配」找到根字段，再沿路径下钻取真实类型。
       * 下钻失败（路径不存在）就是真错误 —— 模板 / from 写错字段名。
       */
      /*
       * 所有输入的类型都是**真实类型**（prompt 也一样 —— 它的输入类型由
       * `flow.fieldTypes` 经 lower 冻结后传入，没有占位）。
       *
       * 所以这里统一按真类型比对，prompt 不再豁免。
       */
      const resolved = resolvePath(table, field);
      if (!resolved) {
        issues.push({
          kind: "unknown-field",
          node: node.id,
          field,
          suggestion: nearest(field, allFields),
        });
        continue;
      }

      const wantT = toField(ref);
      if (!wantT) continue; /* 宽松 / 联合类型：表达不了结构，不比对 */

      /* 消费者自己就没解析出类型（materialize 的 UNRESOLVED 标记）—— 只验存在性 */
      if (wantT.description === UNRESOLVED) continue;

      /*
       * 允许「可空 vs 非空」的差异。
       *
       * 消费者声明 `string | null` 而生产者保证非空（或反过来）是常见的
       * 声明粒度不同：
       *   - 消费者写宽：我不知道上游会不会给空
       *   - 生产者写窄：我一定能产出
       * 两者不矛盾 —— 消费者按更宽的类型处理值是安全的。
       *
       * 只有「形状本身不同」（object vs array、字段名不同）才是真错误。
       */
      const want = canonicalField(ignoreNullishField(wantT));
      const got = canonicalField(ignoreNullishField(resolved.type));
      if (want !== got) {
        issues.push({
          kind: "input-schema-mismatch",
          node: node.id,
          field,
          expected: got,
          actual: want,
        });
      }
    }
  }

  /*
   * 纯依赖（`deps`）：只要求字段**存在**，不比对类型。
   *
   * 这些字段的值不会被节点读取（`{{#if x}}` 只取真假、探针只是等上游完成），
   * 所以类型不构成契约。但它们必须真的有人产出，否则节点永远等不到。
   */
  for (const node of flow.nodes) {
    for (const field of node.deps ?? []) {
      if (resolvePath(table, field)) continue;
      issues.push({
        kind: "unknown-field",
        node: node.id,
        field,
        suggestion: nearest(field, allFields),
      });
    }
  }

  for (const node of flow.nodes) {
    if (!node.when) continue;

    /*
     * ── 条件引用的字段必须存在、且被节点订阅 ──
     *
     * 这是**节点图层面**的检查（依赖 node.inputs / deps），
     * 不属于条件语义，所以留在这里而不进 checkCond。
     */
    for (const field of fieldsIn(node.when)) {
      /*
       * 用 `resolvePath` 而不是 `table.has` —— 条件里常写**子路径**
       * （`input.score`），而字段表里只有生产者声明的根字段（`input`）。
       * 直接 has 会把合法路径判成「未知字段」（实测踩过）。
       */
      if (!resolvePath(table, field)) {
        issues.push({
          kind: "unknown-field",
          node: node.id,
          field,
          suggestion: nearest(field, allFields),
        });
        continue;
      }

      /*
       * `when` 引用的字段必须被节点订阅 —— 否则条件在字段产出前就被求值。
       * 订阅有两种方式：`inputs`（要值）或 `deps`（只等）。
       */
      if (!(field in node.inputs) && !(node.deps ?? []).includes(field)) {
        issues.push({ kind: "undeclared-when-field", node: node.id, field });
      }

      /*
       * 枚举值域的字面量检查（非集合算子）。
       *
       * 集合算子的字面量按**元素类型**比（在 checkCond 的 ④ 里），
       * 这里跳过 —— 否则会把「数组字段的元素」拿去和「数组的值域」比，
       * 误报「case_strategy 不在 array<enum> 里」。
       */
      const fieldSchema = table.get(field);
      const dom = fieldSchema ? domainOf(fieldSchema) : { kind: "opaque" as const };
      if (containsSetOp(node.when, field)) {
        /* 集合算子的字面量留给 checkCond */
      } else if (dom.kind === "enum") {
        const allowedStr = dom.values.filter((v): v is string => typeof v === "string");
        if (allowedStr.length > 0) {
          for (const lit of literalsIn(node.when)) {
            if (typeof lit !== "string") continue;
            if (!allowedStr.includes(lit)) {
              issues.push({
                kind: "literal-out-of-domain",
                node: node.id,
                field,
                literal: lit,
                allowed: allowedStr,
              });
            }
          }
        }
      }
    }

    /*
     * 条件语义检查统一走 `checkCond`。
     *
     * 同一批规则也给模板的 `${if}` 用（见 flow/checker.ts）——
     * 否则「if 语句里非法、模板里合法」会让两个入口对同一语义给出
     * 不同结论，这种不一致极难排查。
     */
    for (const i of checkCond(node.when, (path) => resolvePath(table, path)?.type ?? null)) {
      issues.push({ ...i, node: node.id });
    }
  }

  const { cycle, selfCycles } = findCycle(flow.nodes, producers);
  for (const sc of selfCycles) {
    issues.push({ kind: "self-cycle", node: sc.node, field: sc.field });
  }
  if (cycle) issues.push({ kind: "cycle", path: cycle });

  /*
   * 暴露的字段必须存在。
   *
   * 用 `resolvePath` 而不是 `table.has` —— 类型表里 `output` 是**一整棵树**
   * （契约 seed 的结果），`output.reply` 这类子路径不在表的键里，
   * 要沿路径下钻才算查得到。
   */
  for (const field of flow.exposes) {
    if (!resolvePath(table, field)) issues.push({ kind: "unknown-expose", field });
  }

  if (issues.length > 0) return err({ flowId: flow.id, issues });

  return ok({
    id: flow.id,
    table: Object.fromEntries(table),
    producers,
    consumers,
    nodes: flow.nodes,
    exposes: flow.exposes,
    requiredOutputs: flow.requiredOutputs ?? [],
    /* 自环已在上面报错，能走到这里的都是无自环的图 */
    deps: buildDeps(flow.nodes, producers).deps,
  });
}


type Domain =
  | { kind: "enum"; values: readonly Literal[] }
  | { kind: "number" }
  | { kind: "opaque" };

function domainOf(t: FieldType): Domain {
  if (t.kind === "bool") return { kind: "enum", values: [true, false] };
  if (t.kind === "enum") {
    const values = t.values.filter(isLiteral);
    if (values.length > 0) return { kind: "enum", values };
  }
  if (t.kind === "int" || t.kind === "float") return { kind: "number" };
  return { kind: "opaque" };
}

function isLiteral(v: unknown): v is Literal {
  return typeof v === "string" || typeof v === "number" || typeof v === "boolean";
}


export { evalCondition } from "@silvermelon233/cflows-schema";
import { literalsIn } from "@silvermelon233/cflows-schema";

function fieldsIn(c: Cond, into: Set<string> = new Set()): Set<string> {
  if ("all" in c) {
    for (const x of c.all) fieldsIn(x, into);
  } else if ("any" in c) {
    for (const x of c.any) fieldsIn(x, into);
  } else if ("not" in c) {
    fieldsIn(c.not, into);
  } else {
    const f = leftFieldOf(c);
    if (f !== null) into.add(f);
  }
  return into;
}




/** 展开条件树，取出所有叶子（带 op 的节点）。 */
/**
 * 这个算子是否要求操作数**非 null**。
 *
 *   eq / ne      不要求 —— `a == null` / `a != "x"` 都是合法且有意义的
 *   gt/gte/lt/lte 要求 —— `null > 0` 没有意义
 *   in           要求 —— `null in (...)` 没有意义
 *   contains*    要求 —— `null contains x` 没有意义
 */
/** 这个条件里是否有针对该字段的集合算子（elementOf）。 */
function containsSetOp(c: Cond, field: string): boolean {
  for (const leaf of leavesIn(c)) {
    if (leaf.field === field && leaf.op === "elementOf") return true;
  }
  return false;
}

/** 是否是标量类型（能参与相等比较）。 */
function isScalarKind(kind: string): boolean {
  return kind === "str" || kind === "int" || kind === "float" || kind === "bool" || kind === "enum";
}

function needsNonNull(op: OpName): boolean {
  return op !== "eq" && op !== "ne";
}

interface Leaf {
  readonly op: OpName;
  /** 字段名；左操作数是字面量时为 null。 */
  readonly field: string | null;
  /** `a!` —— 字段被断言非 null。 */
  readonly nonNull: boolean;
  /** `a > b` 的右值字段；字面量比较时为 undefined。 */
  readonly otherField?: string;
  /** `b!` —— 右值字段被断言非 null。 */
  readonly otherNonNull: boolean;
}

function leavesIn(c: Cond, out: Leaf[] = []): Leaf[] {
  if ("all" in c) {
    for (const x of c.all) leavesIn(x, out);
  } else if ("any" in c) {
    for (const x of c.any) leavesIn(x, out);
  } else if ("not" in c) {
    leavesIn(c.not, out);
  } else {
    const of = otherFieldOf(c);
    out.push({
      op: c.op,
      field: leftFieldOf(c),
      nonNull: (c as { nonNull?: boolean }).nonNull === true,
      otherNonNull: otherNonNullOf(c),
      ...(of ? { otherField: of } : {}),
    });
  }
  return out;
}


/**
 * 某个算子的「字面量期望类型」。
 *
 * ## elementOf 有两个方向，期望类型不同
 *
 *   field 是**数组**（容器）→ values 是要找的元素 → 期望 = 数组元素类型
 *       {field:"tools", op:"elementOf", values:["case_strategy"]}
 *
 *   field 是**标量**（元素）→ values 是集合     → 期望 = 字段自身的类型
 *       {field:"type", op:"elementOf", values:["学情学需类","异议类"]}
 *
 * 这与运行期 eval 的分派规则完全一致（都是看 `Array.isArray(v)`），
 * 但编译期只能看类型 —— 两者必须给出相同结论。
 *
 */
function inElementTypeOf(op: OpName, fieldType: FieldType): FieldType | null {
  if (op === "elementOf") {
    return fieldType.kind === "array" ? fieldType.items : fieldType;
  }
  return null;
}

/**
 * 取这个叶子条件里「按期望类型校验」的字面量。
 *
 *   elementOf 用 `values`（元组）
 */
function literalsOfLeaf(when: Cond, leaf: Leaf): readonly Literal[] {
  /* 找到对应叶子的原始对象（leavesIn 丢掉了 values） */
  const found = findLeaf(when, leaf);
  if (!found || "all" in found || "any" in found || "not" in found) return [];
  const o = found as { value?: Literal; values?: readonly Literal[] };
  if (Array.isArray(o.values)) return o.values;
  return o.value === undefined ? [] : [o.value];
}

function findLeaf(c: Cond, want: Leaf): Cond | null {
  if ("all" in c) {
    for (const x of c.all) { const r = findLeaf(x, want); if (r) return r; }
    return null;
  }
  if ("any" in c) {
    for (const x of c.any) { const r = findLeaf(x, want); if (r) return r; }
    return null;
  }
  if ("not" in c) return findLeaf(c.not, want);
  return c.op === want.op && leftFieldOf(c) === want.field ? c : null;
}

/** 一个字面量能否作为该类型的值。 */
function literalFits(t: FieldType, lit: Literal): boolean {
  if (lit === null) return t.nullish === true;
  switch (t.kind) {
    case "str":
      return typeof lit === "string";
    case "int":
      return typeof lit === "number" && Number.isInteger(lit);
    case "float":
      return typeof lit === "number";
    case "bool":
      return typeof lit === "boolean";
    case "enum":
      return typeof lit === "string" && t.values.includes(lit);
    default:
      return false;
  }
}

/**
 * 节点依赖 + 自环。
 *
 * ## 为什么自环要单独报
 *
 * 早先这里写的是 `if (p.id !== node.id) set.add(p.id)` —— **主动排除自己**。
 * 于是 `x = f(x)` 这种「等自己先算完再算自己」的写法：
 *
 *   · 不进依赖图 → `findCycle` 看不到
 *   · 保存/发布全部通过
 *   · 运行期才炸，而且报的是「节点 llmX 缺字段 x」
 *
 * 最后那条错误信息是致命的误导 —— 用户看到「缺字段 x」会去检查字段
 * 有没有传进来，根本想不到是自己引用了自己。
 *
 * 现在自环被记录并在 `findCycle` 之前报出来，带明确的修复建议。
 */
function buildDeps<Ctx>(
  nodes: readonly NodeDef<Ctx>[],
  producers: ReadonlyMap<string, readonly NodeDef<Ctx>[]>,
): {
  readonly deps: ReadonlyMap<string, ReadonlySet<string>>;
  /** `[节点 id, 字段]` —— 节点读了自己写的字段。 */
  readonly selfCycles: readonly { readonly node: string; readonly field: string }[];
} {
  const deps = new Map<string, Set<string>>();
  const selfCycles: { node: string; field: string }[] = [];

  for (const node of nodes) {
    const set = new Set<string>();
    for (const field of Object.keys(node.inputs)) {
      for (const p of producers.get(field) ?? []) {
        if (p.id === node.id) {
          selfCycles.push({ node: node.id, field });
        } else {
          set.add(p.id);
        }
      }
    }
    deps.set(node.id, set);
  }
  return { deps, selfCycles };
}

function findCycle<Ctx>(
  nodes: readonly NodeDef<Ctx>[],
  producers: ReadonlyMap<string, readonly NodeDef<Ctx>[]>,
): {
  readonly cycle: string[] | undefined;
  readonly selfCycles: readonly { readonly node: string; readonly field: string }[];
} {
  const { deps, selfCycles } = buildDeps(nodes, producers);
  const state = new Map<string, 0 | 1 | 2>();

  const visit = (id: string, stack: string[]): string[] | undefined => {
    const s = state.get(id) ?? 0;
    if (s === 2) return undefined;
    if (s === 1) return [...stack.slice(stack.indexOf(id)), id];

    state.set(id, 1);
    for (const d of deps.get(id) ?? []) {
      const found = visit(d, [...stack, id]);
      if (found) return found;
    }
    state.set(id, 2);
    return undefined;
  };

  for (const n of nodes) {
    const found = visit(n.id, []);
    if (found) return { cycle: found, selfCycles };
  }
  return { cycle: undefined, selfCycles };
}

/**
 * 解析一条输入引用，返回它对应的真实类型。
 *
 * ## 为什么需要路径解析
 *
 * 字段表里的键是**生产者声明的根字段**（`feedback.context`），
 * 而模板里写的是**完整路径**（`feedback.context.scope.planName`）。
 * 两者不是同一个字符串，不能直接查表。
 *
 * 规则：**最长前缀匹配**。从完整路径出发，不断去掉最后一段，直到命中
 * 字段表里的键；然后沿剩下的路径段下钻取类型。
 *
 *   `feedback.context.scope.planName`
 *     → 命中根字段 `feedback.context`（类型 object）
 *     → 下钻 `scope.planName` → 得到真实类型
 *
 * 下钻失败（中途不是 object、或字段不存在）返回 null —— 那是真错误。
 */
export function resolvePath(
  table: ReadonlyMap<string, FieldType>,
  field: string,
): { root: string; type: FieldType } | null {
  /*
   * 匹配规则与运行期**共用同一份实现**（field-path.ts）——
   * 编译期和运行期一旦漂移，就会出现「类型校验通过、运行期取不到值」。
   */
  const ref = resolveFieldRef(field, (k) => table.has(k));
  const rootType = table.get(ref.key);
  if (!rootType) return null;

  /*
   * 命中了根字段，沿剩余路径下钻。
   *
   * `typeAtPath` 是与 materialize / 编辑器**同一份** FieldType 下钻逻辑
   * （支持 object / map / array 穿透，穿过 map / array 后强制可空）。
   *
   * 下钻失败 = 路径确实不存在（`facts.不存在的key.value`）→ 返回 null，
   * 调用方报 `unknown-field`。**不能回退到根类型** —— 那会让「字段不存在」
   * 看起来像「字段存在但类型是 object」，于是漏报。
   */
  const t = typeAtPath(rootType, ref.rest.join("."));
  if (!t) return null;
  return { root: ref.key, type: t };
}

function nearest(input: string, candidates: readonly string[]): string | undefined {
  let best: { name: string; dist: number } | undefined;
  for (const c of candidates) {
    const d = editDistance(input, c);
    if (d <= 2 && (!best || d < best.dist)) best = { name: c, dist: d };
  }
  return best?.name;
}

function editDistance(a: string, b: string): number {
  const dp: number[] = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i++) {
    let prev = dp[0]!;
    dp[0] = i;
    for (let j = 1; j <= b.length; j++) {
      const cur = dp[j]!;
      dp[j] = Math.min(
        dp[j]! + 1,
        dp[j - 1]! + 1,
        prev + (a[i - 1] === b[j - 1] ? 0 : 1),
      );
      prev = cur;
    }
  }
  return dp[b.length]!;
}

