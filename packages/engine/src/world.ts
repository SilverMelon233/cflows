/**
 * world：所有节点共享的字段世界。
 *
 * 节点只声明「读哪些字段、写哪些字段」，不声明先后。字段有三种状态：
 * absent（还没有）/ pending（已被预占，正在算）/ defined（有值了，含 null）。
 *
 * **write-once**：字段一旦有值就冻结，第二次写直接报错。
 * 派发时先 `reserve()` 同步占位，再异步执行 —— 检查与占位之间没有
 * await，所以在 JS 单线程下是原子的。
 */

import { err, ok, type Result } from "neverthrow";

export interface ConflictDetail {
  readonly key: string;
  readonly owner: string;
  readonly claimant: string;
  readonly ownerState: CellState;
}

export type WorldError =
  | { readonly kind: "conflict"; readonly conflicts: readonly ConflictDetail[] }
  | {
      readonly kind: "write-once";
      readonly key: string;
      readonly by: string;
      readonly reason: "not-reserved" | "not-owner" | "already-defined";
      readonly owner?: string;
    };

export function describeWorldError(e: WorldError): string {
  if (e.kind === "conflict") {
    const lines = e.conflicts.map((c) => {
      const why =
        c.ownerState === "defined"
          ? `${c.owner} 已经产出了值`
          : `${c.owner} 正在计算（已预占）`;
      return `  ${c.key}：${why}，${c.claimant} 又试图产出`;
    });
    return [
      `字段冲突（${e.conflicts.length} 处）：`,
      ...lines,
      "  → 一个字段只能有一个生产者。要么给两者补上互不重叠的 when，要么让其中一个写别的字段。",
    ].join("\n");
  }

  switch (e.reason) {
    case "not-reserved":
      return `字段 ${e.key} 还没预占就写入（节点 ${e.by}）。派发时必须先 reserve 再 define。`;
    case "not-owner":
      return `字段 ${e.key} 由 ${e.owner} 预占，节点 ${e.by} 无权写入。`;
    case "already-defined":
      return `字段 ${e.key} 已被 ${e.owner} 写入，节点 ${e.by} 试图覆盖。字段一旦有值就冻结。`;
  }
}

export type CellState = "pending" | "defined";

export type Cell<T = unknown> =
  | { readonly state: "pending"; readonly by: string }
  | { readonly state: "defined"; readonly value: T; readonly by: string };

export type ReadResult<T = unknown> =
  | { readonly state: "defined"; readonly value: T; readonly by: string }
  | { readonly state: "pending"; readonly by: string }
  | { readonly state: "absent" };

export interface FieldEvent {
  readonly key: string;
  readonly by: string;
}

export interface Watchable {
  readonly id: string;
  readonly inputs: Readonly<Record<string, unknown>>;
}

export class World {
  private readonly cells = new Map<string, Cell>();

  private readonly watchers = new Map<string, Set<Watchable>>();

  private readonly queue: FieldEvent[] = [];

  watch(node: Watchable): void {
    for (const key of Object.keys(node.inputs)) {
      let set = this.watchers.get(key);
      if (!set) {
        set = new Set();
        this.watchers.set(key, set);
      }
      set.add(node);
    }
  }

  watchersOf(key: string): ReadonlySet<Watchable> {
    return this.watchers.get(key) ?? EMPTY_WATCHERS;
  }

  reserve(by: string, keys: readonly string[]): Result<void, WorldError> {
    const conflicts: ConflictDetail[] = [];
    for (const key of keys) {
      const cur = this.cells.get(key);
      if (cur) {
        conflicts.push({ key, owner: cur.by, claimant: by, ownerState: cur.state });
      }
    }
    if (conflicts.length > 0) return err({ kind: "conflict", conflicts });

    for (const key of keys) this.cells.set(key, { state: "pending", by });
    return ok(undefined);
  }

  define<T>(by: string, key: string, value: T): Result<void, WorldError> {
    const cur = this.cells.get(key);
    if (!cur) return err({ kind: "write-once", key, by, reason: "not-reserved" });
    if (cur.state === "defined") {
      return err({ kind: "write-once", key, by, reason: "already-defined", owner: cur.by });
    }
    if (cur.by !== by) {
      return err({ kind: "write-once", key, by, reason: "not-owner", owner: cur.by });
    }

    this.cells.set(key, { state: "defined", value, by });
    this.queue.push({ key, by });
    return ok(undefined);
  }

  defineAll(by: string, values: Readonly<Record<string, unknown>>): Result<void, WorldError> {
    for (const [key, value] of Object.entries(values)) {
      const r = this.define(by, key, value);
      if (r.isErr()) return r;
    }
    return ok(undefined);
  }

  seed(key: string, value: unknown): Result<void, WorldError> {
    const cur = this.cells.get(key);
    if (cur) {
      return err({ kind: "write-once", key, by: "seed", reason: "already-defined", owner: cur.by });
    }
    this.cells.set(key, { state: "defined", value, by: "seed" });
    this.queue.push({ key, by: "seed" });
    return ok(undefined);
  }

  seedAll(values: Readonly<Record<string, unknown>>): Result<void, WorldError> {
    for (const [key, value] of Object.entries(values)) {
      const r = this.seed(key, value);
      if (r.isErr()) return r;
    }
    return ok(undefined);
  }

  read<T = unknown>(key: string): ReadResult<T> {
    const cur = this.cells.get(key);
    if (!cur) return { state: "absent" };
    if (cur.state === "pending") return { state: "pending", by: cur.by };
    return { state: "defined", value: cur.value as T, by: cur.by };
  }

  value<T = unknown>(key: string): T | undefined {
    const r = this.read<T>(key);
    return r.state === "defined" ? r.value : undefined;
  }

  nextEvent(): FieldEvent | undefined {
    return this.queue.shift();
  }

  get hasEvents(): boolean {
    return this.queue.length > 0;
  }

  has(key: string): boolean {
    return this.cells.has(key);
  }

  snapshot(): Record<string, unknown> {
    const out: Record<string, unknown> = {};
    for (const [key, cell] of this.cells) {
      if (cell.state === "defined") out[key] = cell.value;
    }
    return out;
  }

  unsettled(keys: readonly string[]): string[] {
    return keys.filter((k) => this.read(k).state !== "defined");
  }
}

const EMPTY_WATCHERS: ReadonlySet<Watchable> = new Set();