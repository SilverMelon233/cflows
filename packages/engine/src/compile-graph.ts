/**
 * `compile.ts` 的**依赖图与路径解析**（从 `compile.ts` 抽出）。
 *
 *   - `buildDeps` / `findCycle`：节点依赖图 + 自环/成环检测
 *   - `resolvePath` / `nearest` / `editDistance`：输入引用的路径解析
 *     （最长前缀匹配 + 编辑距离提示）
 *
 * 这些不依赖 `compileFlow` 的过程状态，只吃 `NodeDef` 表与 `Cond` 等纯数据。
 */

import { typeAtPath, resolveFieldRef } from "@silvermelon233/cflows-schema";
import type { FieldType } from "@silvermelon233/cflows-schema";
import type { NodeDef } from "./compile.js";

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
export function buildDeps<Ctx>(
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

export function findCycle<Ctx>(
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

export function nearest(input: string, candidates: readonly string[]): string | undefined {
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
