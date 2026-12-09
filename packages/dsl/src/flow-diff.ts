/**
 * flow 定义的结构化 diff。
 *
 * ## 为什么不直接对 JSON 文本做 diff
 *
 * 文本 diff 有两个致命噪音：
 *
 *   1. 键顺序变化会被当成「改动」（而它不影响语义）
 *   2. 改一个字段名会让整行前后都标红，看不出真正变的是什么
 *
 * 所以这里按**语义单元**比较：字段表按 key 对比、节点按 id 对比、
 * 节点内部按属性对比。输出是「新增 / 删除 / 修改」三类结构化差异。
 *
 * ## 为什么单独一个文件
 *
 * 这是纯函数逻辑，不依赖 Svelte。放独立文件既能被组件引用，
 * 也能单独测（不需要渲染组件）。
 */

import type { FieldType } from "@silvermelon233/cflows-schema";
import { describeType } from "@silvermelon233/cflows-schema";

/* ═══════════════ 类型 ═══════════════ */

export type DiffKind = "added" | "removed" | "changed";

export interface DiffLine {
  kind: DiffKind;
  /** 差异的位置描述，如「inputs.result.text」 */
  path: string;
  /** 旧值（added 时为 undefined） */
  before?: string;
  /** 新值（removed 时为 undefined） */
  after?: string;
}

export interface NodeDiff {
  nodeId: string;
  kind: DiffKind;
  /** 节点类型（llm / prompt …），用于展示 */
  nodeKind: string;
  /** 节点内部的差异 */
  changes: DiffLine[];
}

export interface FlowDiff {
  /** flow 级的差异（说明、输入、输出） */
  meta: DiffLine[];
  /** 节点级差异 */
  nodes: NodeDiff[];
  /** 总差异条数，用于「无变化」判断 */
  total: number;
}

/** 编辑器/API 的 flow 形状（与后端 StoredFlow 对应）。 */
export interface FlowLike {
  name: string;
  description?: string;
  inputs?: Record<string, FieldType>;
  outputs?: Record<string, FieldType>;
  nodes?: Array<Record<string, any>>;
}

/* ═══════════════ 主入口 ═══════════════ */

/**
 * 比较两个版本。
 *
 * @param before 旧版本
 * @param after  新版本
 */
export function diffFlows(before: FlowLike, after: FlowLike): FlowDiff {
  const meta: DiffLine[] = [];

  if ((before.description ?? "") !== (after.description ?? "")) {
    meta.push({
      kind: "changed",
      path: "description",
      before: before.description ?? "",
      after: after.description ?? "",
    });
  }

  diffFieldTable("inputs", before.inputs ?? {}, after.inputs ?? {}, meta);
  diffFieldTable("outputs", before.outputs ?? {}, after.outputs ?? {}, meta);

  const nodes = diffNodes(before.nodes ?? [], after.nodes ?? []);

  return {
    meta,
    nodes,
    total: meta.length + nodes.reduce((n, d) => n + d.changes.length + (d.kind === "added" || d.kind === "removed" ? 1 : 0), 0),
  };
}

/* ═══════════════ 字段表 ═══════════════ */

function diffFieldTable(
  label: string,
  before: Record<string, FieldType>,
  after: Record<string, FieldType>,
  out: DiffLine[],
): void {
  for (const [k, v] of Object.entries(after)) {
    if (!(k in before)) {
      out.push({ kind: "added", path: `${label}.${k}`, after: describeType(v) });
    }
  }
  for (const [k, v] of Object.entries(before)) {
    if (!(k in after)) {
      out.push({ kind: "removed", path: `${label}.${k}`, before: describeType(v) });
    }
  }
  for (const [k, a] of Object.entries(after)) {
    const b = before[k];
    if (!b) continue;
    const sa = describeType(a);
    const sb = describeType(b);
    if (sa !== sb) out.push({ kind: "changed", path: `${label}.${k}`, before: sb, after: sa });
  }
}

/* ═══════════════ 节点 ═══════════════ */

function diffNodes(
  before: Array<Record<string, any>>,
  after: Array<Record<string, any>>,
): NodeDiff[] {
  const byIdBefore = new Map(before.map((n) => [String(n.id), n]));
  const byIdAfter = new Map(after.map((n) => [String(n.id), n]));
  const out: NodeDiff[] = [];

  /* 新增 */
  for (const [id, n] of byIdAfter) {
    if (byIdBefore.has(id)) continue;
    out.push({
      nodeId: id,
      kind: "added",
      nodeKind: String(n.kind),
      changes: [{ kind: "added", path: id, after: String(n.kind) }],
    });
  }

  /* 删除 */
  for (const [id, n] of byIdBefore) {
    if (byIdAfter.has(id)) continue;
    out.push({
      nodeId: id,
      kind: "removed",
      nodeKind: String(n.kind),
      changes: [{ kind: "removed", path: id, before: String(n.kind) }],
    });
  }

  /* 修改 */
  for (const [id, b] of byIdBefore) {
    const a = byIdAfter.get(id);
    if (!a) continue;

    const changes: DiffLine[] = [];

    if (b.kind !== a.kind) {
      changes.push({ kind: "changed", path: "kind", before: String(b.kind), after: String(a.kind) });
    }

    diffFieldTable("reads", b.reads ?? {}, a.reads ?? {}, changes);
    diffFieldTable("writes", b.writes ?? {}, a.writes ?? {}, changes);

    /* 条件：结构比较（顺序无关） */
    const whenBefore = stable(b.when);
    const whenAfter = stable(a.when);
    if (whenBefore !== whenAfter) {
      changes.push({
        kind: "changed",
        path: "when",
        before: whenBefore === "—" ? "（无条件）" : whenBefore,
        after: whenAfter === "—" ? "（无条件）" : whenAfter,
      });
    }

    /* 各类型专属属性 */
    const FIELDS: Record<string, string[]> = {
      request: ["from"],
      output: ["from"],
      function: ["fn", "bind"],
      prompt: ["template"],
      llm: ["mode", "schema", "system", "slots", "rename", "textField"],
    };
    for (const field of FIELDS[String(a.kind)] ?? []) {
      const vb = stable(b[field]);
      const va = stable(a[field]);
      if (vb !== va) {
        changes.push({ kind: "changed", path: field, before: vb, after: va });
      }
    }

    if (changes.length > 0) {
      out.push({ nodeId: id, kind: "changed", nodeKind: String(a.kind), changes });
    }
  }

  /* 稳定排序：先按 nodeId，新增/删除排在修改前面 */
  const order: Record<DiffKind, number> = { added: 0, removed: 1, changed: 2 };
  out.sort((x, y) => order[x.kind] - order[y.kind] || x.nodeId.localeCompare(y.nodeId));
  return out;
}

/* ═══════════════ 稳定序列化 ═══════════════ */

/**
 * 把任意值序列化成可比较的字符串。
 *
 * 键排序，所以 `{a:1,b:2}` 与 `{b:2,a:1}` 相等 ——
 * 编辑器的对象字段顺序可能变，但那不算「改了流程」。
 */
function stable(v: unknown): string {
  if (v === undefined || v === null) return "—";
  if (typeof v === "string") return v === "" ? "（空）" : v;
  if (typeof v !== "object") return String(v);
  if (Array.isArray(v)) return `[${v.map(stable).join(", ")}]`;

  const obj = v as Record<string, unknown>;
  const keys = Object.keys(obj).sort();
  return `{ ${keys.map((k) => `${k}: ${stable(obj[k])}`).join(", ")} }`;
}