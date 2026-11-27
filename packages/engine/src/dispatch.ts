/**
 * 执行器：消息驱动的并行派发。
 *
 * 主循环每轮做两件事：
 *   ① 清空事件队列 —— 每条事件唤醒订阅它的节点
 *   ② 全量扫一遍未启动的节点 —— 覆盖「零输入节点」与「被并发上限推迟过」的情况
 *
 * 节点启动后 `void spawn(...)` 不等待，所以互不依赖的节点真的并行。
 * 等待判据只有 `mayStillArrive(field)`：还有没有生产者会产出它。
 */

import { ResultAsync, err, ok, type Result } from "neverthrow";

import {
  evalCondition,
  failureKind,
  type CompiledFlow,
  type NodeDef,
  type NodeFailure,
} from "./compile.js";
import { World, type WorldError } from "./world.js";
import { drillValue, resolveFieldRef, type FieldRef } from "@silvermelon233/cflows-schema";
import { toZod, type FieldType } from "@silvermelon233/cflows-schema";
import { toField } from "./compile.js";

/**
 * 读一个节点声明的字段类型（统一成 FieldType）。
 *
 * 节点声明里可能是 zod（手写节点），编译期已归一化过一次，但 dispatch
 * 拿到的仍是原始声明 —— 所以这里再归一化。返回 null 表示表达不了
 * （z.any() / 联合类型），调用方按「不约束」处理。
 */
function fieldTypeOf<C>(node: NodeDef<C>, field: string): FieldType | null {
  const ref = node.outputs[field] ?? node.inputs[field];
  return ref ? toField(ref) : null;
}

export type DispatchError =
  | { readonly kind: "world"; readonly error: WorldError }
  | { readonly kind: "node-failed"; readonly node: string; readonly message: string }
  | { readonly kind: "node-retry"; readonly node: string; readonly message: string }
  | { readonly kind: "bad-output"; readonly node: string; readonly message: string }
  | {
      readonly kind: "missing-input";
      readonly node: string;
      readonly missing: readonly { readonly field: string; readonly state: string }[];
    }
  | {
      readonly kind: "unreachable-output";
      readonly missing: readonly string[];
      readonly skippedNodes: readonly string[];
    };

export function describeDispatchError(e: DispatchError): string {
  switch (e.kind) {
    case "world":
      return "世界状态错误";
    case "node-failed":
      return `节点 ${e.node} 执行失败：${e.message}`;
    case "node-retry":
      return `节点 ${e.node} 判定本结果不可用，需要整条 flow 重跑：${e.message}`;
    case "bad-output":
      return `节点 ${e.node} 产出不符声明：${e.message}`;
    case "unreachable-output":
      return [
        `响应字段没有产出：${e.missing.join(", ")}`,
        e.skippedNodes.length > 0
          ? `    被跳过的节点：${e.skippedNodes.join(", ")}`
          : "",
        `    → 通常是某个分支的 when 覆盖不全（如按业务线分流的 default 没配）。`,
        `    → 检查这些节点的触发条件，确保所有输入取值都有分支命中。`,
      ]
        .filter(Boolean)
        .join("\n");

    case "missing-input":
      return [
        `节点 ${e.node} 缺必需输入，且这些字段永远不会产出：`,
        ...e.missing.map((m) => `    ${m.field}（${m.state}）`),
      ].join("\n");
  }
}

export interface DispatchOutcome {
  readonly fields: Record<string, unknown>;
  readonly exposed: Record<string, unknown>;
  readonly executed: readonly string[];
  readonly skipped: readonly string[];
}

export interface DispatchOptions<Ctx = unknown> {
  readonly concurrency?: number;
  readonly onEvent?: (e: DispatchEvent) => void;
  readonly ctx: Ctx;
}

export type DispatchEvent =
  | {
      readonly kind: "node-start";
      readonly node: string;
      readonly nodeKind: string;
      readonly input: Record<string, unknown>;
    }
  | {
      readonly kind: "node-done";
      readonly node: string;
      readonly nodeKind: string;
      readonly ms: number;
      readonly output: Record<string, unknown>;
    }
  | {
      readonly kind: "node-skip";
      readonly node: string;
      readonly nodeKind: string;
      readonly reason: "when";
    }
  | {
      readonly kind: "node-failed";
      readonly node: string;
      readonly nodeKind: string;
      readonly message: string;
    }
  | {
      readonly kind: "node-retry";
      readonly node: string;
      readonly nodeKind: string;
      readonly message: string;
    };

/**
 * 节点订阅的字段 = `inputs`（要值）+ `deps`（只等产出）。
 *
 * `deps` 里的字段产出后节点就该被唤醒 —— 它虽然不读值，但**必须在场**
 * 才能执行（例如 `{{#if x}}` 要等 x 有值才能判真假、探针要等上游跑完）。
 */
function watchedFields(node: NodeDef<never>): string[] {
  const keys = Object.keys(node.inputs);
  for (const f of node.deps ?? []) if (!keys.includes(f)) keys.push(f);
  return keys;
}

/** 有没有纯依赖（决定「零输入节点能否立刻执行」）。 */
function hasDeps(node: NodeDef<never>): boolean {
  return (node.deps ?? []).length > 0;
}

export function dispatch<Ctx = unknown>(
  compiled: CompiledFlow<Ctx>,
  seeds: Record<string, unknown>,
  options: DispatchOptions<Ctx>,
): ResultAsync<DispatchOutcome, DispatchError> {
  const run = async (): Promise<Result<DispatchOutcome, DispatchError>> => {
  const world = new World();
  const executed: string[] = [];
  const skipped: string[] = [];
  const started = new Set<string>();
  const inflight = new Set<Promise<void>>();

  let fatal: DispatchError | undefined;

  let running = 0;

  /*
   * 节点的**订阅** = inputs（要值）+ deps（只等产出）。
   * 两者都必须在字段变化时唤醒它，否则 deps 字段产出后节点不会被调度。
   */
  for (const node of compiled.nodes) {
    world.watch({
      id: node.id,
      inputs: Object.fromEntries(watchedFields(node).map((f) => [f, node.inputs[f] ?? (undefined as never)])),
    });
  }

  const seeded = world.seedAll(seeds);
  if (seeded.isErr()) {
    return err({ kind: "world", error: seeded.error });
  }

  /** FieldType 是否允许缺失（nullish）—— 允许时缺值填 null 而不是无限等待。 */
  const acceptsMissing = (t: FieldType | null): boolean => t === null || t.nullish === true;

  /**
   * 把一个**可能带点路径**的字段名，解析到 world 里真实存在的字段 + 剩余路径。
   *
   * ## 为什么需要
   *
   * prompt 的输入是模板变量（`feedback.context.scope.planName`），而 world
   * 里只有生产者声明的字段（`feedback.context`）。两者的关系是「最长前缀」。
   *
   *   feedback.context.scope.planName
   *     → world 字段 `feedback.context`，剩余路径 ["scope","planName"]
   *
   * 这样 world 不必为每个叶子路径各存一份，而模板仍能拿到完整路径的值。
   */
  /*
   * 匹配规则与编译期**共用同一份实现**（field-path.ts）。
   * 判据：字段表里有（说明是声明过的字段）或 world 里已经存在。
   */
  const resolveWire = (field: string): FieldRef =>
    resolveFieldRef(
      field,
      (k) => compiled.table[k] !== undefined || world.has(k),
    );

  /** 读一个（可能带路径的）字段的当前值。 */
  const readAt = (field: string): { state: "defined"; value: unknown } | { state: "absent" | "pending" } => {
    const { key, rest } = resolveWire(field);
    const r = world.read(key);
    if (r.state !== "defined") return { state: r.state };
    if (rest.length === 0) return { state: "defined", value: r.value };
    const v = drillValue(r.value, rest);
    return v === undefined ? { state: "absent" } : { state: "defined", value: v };
  };

  const mayStillArrive = (field: string): boolean => {
    const { key } = resolveWire(field);
    if (world.read(key).state === "pending") return true;

    return (compiled.producers.get(key) ?? []).some((p) => !started.has(p.id));
  };

  const readiness = (
    node: NodeDef<Ctx>,
  ): { kind: "ready"; input: Record<string, unknown> } | { kind: "waiting" } | { kind: "skip" } => {
    const input: Record<string, unknown> = {};

    for (const [field] of Object.entries(node.inputs)) {
      const r = readAt(field);

      if (r.state === "defined") {
        input[field] = r.value;
        continue;
      }

      if (mayStillArrive(field)) return { kind: "waiting" };

      if (acceptsMissing(fieldTypeOf(node, field))) {
        input[field] = null;
        continue;
      }
      return { kind: "waiting" };
    }

    /*
     * 纯依赖也要**等到位**才能判 `when`。
     *
     * `deps` 的值不进 input（节点不读它），但 `when` 常常正是拿它做判定
     * （`{{#if genPlanning.tools}}`、`when: genPlanning.type in [...]`）。
     * 不等它产出就判条件，条件会读到 undefined 而被判假 —— 节点永久跳过。
     */
    for (const field of node.deps ?? []) {
      if (field in node.inputs) continue;
      if (readAt(field).state === "defined") continue;
      if (mayStillArrive(field)) return { kind: "waiting" };
      /* 上游已确定不会来 → 让它继续走 when 判定（通常会 skip） */
    }

    /*
     * 条件求值时**必须能读子路径**：字段表里只有生产者声明的根字段
     * （`input`），而条件里常写 `input.score`。直接用 `world.value(f)`
     * 是精确键查找，会返回 undefined → 条件恒假 → 分支被静默跳过（实测踩过）。
     *
     * 所以走 `readAt`（内部用 resolveWire + drillValue），与节点读值
     * 完全同一套规则 —— 编译期和运行期不能有两个「字段存在」的定义。
     */
    if (node.when && !evalCondition(node.when, (f) => {
      const r = readAt(f);
      return r.state === "defined" ? r.value : undefined;
    })) {
      return { kind: "skip" };
    }
    return { kind: "ready", input };
  };

  const limit = options.concurrency ?? Infinity;

  const tryFire = (node: NodeDef<Ctx>): void => {
    if (fatal) return;
    if (started.has(node.id)) return;
    if (running >= limit) return;

    const r = readiness(node);
    if (r.kind === "waiting") return;
    if (r.kind === "skip") {
      if (!started.has(node.id)) {
        started.add(node.id);
        skipped.push(node.id);
        options.onEvent?.({ kind: "node-skip", node: node.id, nodeKind: node.kind ?? "unknown", reason: "when" });
      }
      return;
    }

    started.add(node.id);

    const reserved = world.reserve(node.id, Object.keys(node.outputs));
    if (reserved.isErr()) {
      fatal = { kind: "world", error: reserved.error };
      return;
    }

    executed.push(node.id);
    options.onEvent?.({ kind: "node-start", node: node.id, nodeKind: node.kind ?? "unknown", input: r.input });

    const t0 = Date.now();
    const p = (async () => {
      const result = await node.run(r.input, options.ctx);
      const ms = Date.now() - t0;

      if (result.isErr()) {
        const failure: NodeFailure = result.error;
        const kind = failureKind(failure);
        options.onEvent?.({
          kind: kind === "retry" ? "node-retry" : "node-failed",
          node: node.id,
          nodeKind: node.kind ?? "unknown",
          message: failure.message,
        });
        if (kind === "soft") return;
        /*
         * retry 与 fatal 都终止本条 flow，但语义不同：
         * retry 让调用方丢弃这次结果重新排队，fatal 直接对外报错。
         * 两者同时出现时保留先到的那个 —— 若先到的是 fatal，
         * 重试也没有意义（同一个 bug 会再炸一次）。
         */
        if (!fatal) {
          fatal =
            kind === "retry"
              ? { kind: "node-retry", node: node.id, message: failure.message }
              : { kind: "node-failed", node: node.id, message: failure.message };
        }
        return;
      }

      const output = result.value;

      const declared = Object.keys(node.outputs);
      const produced = Object.keys(output);
      const extra = produced.filter((k) => !declared.includes(k));
      if (extra.length > 0) {
        if (!fatal) {
          fatal = {
            kind: "bad-output",
            node: node.id,
            message: `写了未声明的字段：${extra.join(", ")}`,
          };
        }
        return;
      }
      const absent = declared.filter((k) => {
        if (produced.includes(k)) return false;
        /* 可空字段可以不产出（运行期会补 null）；非空必须产出 */
        return !acceptsMissing(fieldTypeOf(node, k));
      });
      if (absent.length > 0) {
        if (!fatal) {
          fatal = {
            kind: "bad-output",
            node: node.id,
            message: `没产出声明的字段：${absent.join(", ")}`,
          };
        }
        return;
      }
      for (const k of declared) {
        if (produced.includes(k)) continue;
        output[k] = null;
      }

      /*
       * 产出校验在 dispatch 边界做 —— 这里是**唯一**把 FieldType 转回 zod 的地方。
       * 类型表本身统一是 FieldType，只在真正校验值时才需要可执行的 schema。
       */
      for (const [field] of Object.entries(node.outputs)) {
        const t = fieldTypeOf(node, field);
        if (!t) continue;
        const parsed = toZod(t).safeParse(output[field]);
        if (!parsed.success) {
          if (!fatal) {
            fatal = {
              kind: "bad-output",
              node: node.id,
              message: `字段 ${field} 类型不符：${parsed.error.message}`,
            };
          }
          return;
        }
        output[field] = parsed.data;
      }

      const written = world.defineAll(node.id, output);
      if (written.isErr()) {
        if (!fatal) fatal = { kind: "world", error: written.error };
        return;
      }

      options.onEvent?.({ kind: "node-done", node: node.id, nodeKind: node.kind ?? "unknown", ms, output });
    })().finally(() => {
      inflight.delete(p);
      running--;
    });

    inflight.add(p);
    running++;
  };

  const drainQueue = (): void => {
    for (let ev = world.nextEvent(); ev; ev = world.nextEvent()) {
      for (const w of world.watchersOf(ev.key)) {
        const node = byId.get(w.id);
        if (node) tryFire(node);
      }
    }
  };

  const byId = new Map(compiled.nodes.map((n) => [n.id, n]));

  for (const node of compiled.nodes) {
    if (!hasDeps(node) && Object.keys(node.inputs).length === 0) tryFire(node);
  }

  for (;;) {
    drainQueue();

    if (!fatal) {
      for (const node of compiled.nodes) {
        if (!started.has(node.id)) tryFire(node);
      }
    }

    if (inflight.size === 0) {
      if (!world.hasEvents) break;
      continue;
    }

    await Promise.race(inflight);
  }

  if (inflight.size > 0) await Promise.allSettled([...inflight]);

  if (fatal) return err(fatal);

  const producers = compiled.producers;

  const willArrive = (field: string): boolean => {
    const { key } = resolveWire(field);
    if (world.read(key).state === "defined") return true;
    const ps = producers.get(key) ?? [];
    return ps.some((p) => !started.has(p.id));
  };

  let changed = true;
  while (changed) {
    changed = false;
    if (fatal) return err(fatal);

    for (const node of compiled.nodes) {
      if (started.has(node.id)) continue;

      const doomed = watchedFields(node).some((field) => !willArrive(field));
      if (doomed) {
        started.add(node.id);
        skipped.push(node.id);
        options.onEvent?.({ kind: "node-skip", node: node.id, nodeKind: node.kind ?? "unknown", reason: "when" });
        changed = true;
      }
    }
  }

  for (const node of compiled.nodes) {
    if (started.has(node.id)) continue;

    const missing: { field: string; state: string }[] = [];
    for (const field of watchedFields(node)) {
      const r = readAt(field);
      if (r.state === "defined") continue;
      missing.push({ field, state: r.state });
    }

    if (missing.length > 0) {
      return err({ kind: "missing-input", node: node.id, missing });
    }
  }

  const fields = world.snapshot();
  const missingRequired = compiled.requiredOutputs.filter((k) => !(k in fields));
  if (missingRequired.length > 0) {
    return err({
      kind: "unreachable-output",
      missing: missingRequired,
      skippedNodes: [...skipped],
    });
  }

  const exposed: Record<string, unknown> = {};
  for (const key of compiled.exposes) {
    if (key in fields) exposed[key] = fields[key];
  }

  return ok({ fields, exposed, executed, skipped });
  };

  return new ResultAsync(run());
}