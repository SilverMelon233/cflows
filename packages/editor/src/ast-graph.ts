/**
 * **AST 图 → 通用 nodes / edges**（框架无关）。
 *
 * 不依赖 Svelte / @xyflow —— 只产出一个通用的 `{ nodes, edges }` 形状，
 * 由各框架的渲染层（SvelteFlow / ReactFlow …）自己转成它的节点类型。
 *
 * ## 节点 id = 语句路径
 *
 * 节点 id 就是 AST 语句路径（`"1.0.2"`），等于 `/patch` 的 stmt 参数，
 * 点节点编辑时直接用它，不需要映射表。
 *
 * ## 边 = 数据依赖（字段产销）
 *
 * 不画执行顺序边 —— 「先算 a 再调 f(a)」已经由「f 读 a」这条依赖边表达。
 * 只画「谁产出 X、谁读 X」，与引擎 DAG 一致。
 */
import dagre from "@dagrejs/dagre";

export interface AstNodeDTO {
  readonly id: string;
  readonly kind: "prompt" | "llm" | "call" | "expr" | "value" | "fail";
  readonly label: string;
  readonly detail: string;
  /** 这条语句所属的 if 条件源码（`null` = 无条件）。 */
  readonly cond: string | null;
  readonly editable: readonly string[];
}

/** `if` 条件的索引（每个 if 只管一条语句）。 */
export interface AstCondDTO {
  readonly stmtId: string;
  readonly cond: string;
}

/** 数据依赖边：`from` 产出的字段被 `to` 读取。 */
export interface AstDepDTO {
  readonly from: string;
  readonly to: string;
  readonly fields: readonly string[];
}

export interface AstGraphDTO {
  readonly nodes: readonly AstNodeDTO[];
  readonly conds: readonly AstCondDTO[];
  /** 数据依赖（字段产销）。与执行顺序是两回事。 */
  readonly deps?: readonly AstDepDTO[];
}

/** 框架无关的流程图节点（渲染层自行加框架特有的字段）。 */
export interface AstFlowNode {
  id: string;
  type: string;
  position: { x: number; y: number };
  data: Record<string, unknown>;
}

export interface AstFlowEdge {
  id: string;
  source: string;
  target: string;
  label?: string;
  [k: string]: unknown;
}

/** 各类节点的尺寸（布局用）。 */
function dims(kind: string | undefined): { w: number; h: number } {
  switch (kind) {
    case "prompt":
      return { w: 210, h: 72 };
    case "llm":
      return { w: 210, h: 76 };
    case "fail":
      return { w: 190, h: 68 };
    default:
      return { w: 190, h: 64 };
  }
}

/** 依赖边标签：最多列 2 个字段，多了用 +N。 */
function shortenFields(fields: readonly string[]): string {
  const name = (f: string) => f.split(".").pop() ?? f;
  if (fields.length <= 2) return fields.map(name).join(", ");
  return `${fields.slice(0, 2).map(name).join(", ")} +${fields.length - 2}`;
}

/**
 * 构造可编辑的 AST 图（框架无关）。
 *
 * @param graph   后端 `/graph` 返回的 DTO
 * @param onEdit  可选：点节点时的回调（渲染层注入，用于「双击编辑」）
 */
export function buildAstFlow(
  graph: AstGraphDTO,
  onEdit?: (nodeId: string) => void,
): { nodes: AstFlowNode[]; edges: AstFlowEdge[] } {
  const nodes: AstFlowNode[] = graph.nodes.map((n) => ({
    id: n.id,
    type: "ast",
    position: { x: 0, y: 0 },
    data: {
      id: n.id,
      kind: n.kind,
      label: n.label,
      detail: n.detail,
      cond: n.cond,
      editable: n.editable,
      ...(onEdit ? { onedit: () => onEdit(n.id) } : {}),
    },
  }));

  const edges: AstFlowEdge[] = [];
  const seen = new Set<string>();
  let depIdx = 0;
  for (const d of graph.deps ?? []) {
    const key = `${d.from}->${d.to}`;
    if (seen.has(key)) continue;
    seen.add(key);
    edges.push({
      id: `dep:${key}`,
      source: d.from,
      target: d.to,
      type: "smoothstep",
      pathOptions: { offset: 28 + depIdx * 26, borderRadius: 12 },
      label: shortenFields(d.fields),
      data: { dep: true, fields: d.fields },
      /*
       * 用通用标记名（渲染层把它转成自己的 MarkerType）。
       * 这里**不 import @xyflow/svelte** —— 内核不绑框架。
       */
      markerEnd: { type: "arrowclosed", width: 13, height: 13, color: "#a78bfa" },
      style: { stroke: "#c4b5fd", strokeWidth: 1.6, strokeDasharray: "4 3" },
      labelStyle: { fill: "#7c3aed", fontSize: 9.5 },
      labelBgStyle: { fill: "#f5f3ff" },
    });
    depIdx++;
  }

  return { nodes: layout(nodes, edges), edges };
}

/** dagre 布局，并把 input/output 两个端点钉到最左/最右。 */
function layout(nodes: AstFlowNode[], edges: AstFlowEdge[]): AstFlowNode[] {
  const g = new dagre.graphlib.Graph();
  g.setGraph({ rankdir: "LR", nodesep: 48, ranksep: 130, marginx: 32, marginy: 32, edgesep: 24 });
  g.setDefaultEdgeLabel(() => ({}));

  for (const n of nodes) {
    const { w, h } = dims((n.data as { kind?: string }).kind);
    g.setNode(n.id, { width: w, height: h });
  }
  for (const e of edges) {
    if (!g.hasNode(e.source) || !g.hasNode(e.target)) continue;
    g.setEdge(e.source, e.target);
  }

  dagre.layout(g);

  const placed = nodes.map((n) => {
    const p = g.node(n.id) as { x: number; y: number } | undefined;
    const { w, h } = dims((n.data as { kind?: string }).kind);
    return { ...n, position: { x: (p?.x ?? 0) - w / 2, y: (p?.y ?? 0) - h / 2 } };
  });

  const input = placed.find((n) => n.id === "__input__");
  const output = placed.find((n) => n.id === "__output__");
  if (placed.length > 0) {
    const minX = Math.min(...placed.map((n) => n.position.x));
    const maxX = Math.max(...placed.map((n) => n.position.x));
    if (input) input.position = { ...input.position, x: minX };
    if (output) output.position = { ...output.position, x: maxX };
  }
  return placed;
}
