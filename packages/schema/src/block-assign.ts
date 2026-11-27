/**
 * 「整块赋值」：把一个节点/命名空间的全部输出，按后缀名映射到目标结构。
 *
 * ## 要解决的问题
 *
 * output 节点现在必须逐字段写：
 *
 *     from:
 *       result.blocked:       genPlanning.blocked
 *       result.choice_reason: genPlanning.choice_reason
 *       result.text:          derived.text
 *
 * 三个字段就要写三行，而且**靠人眼保证名字对得上**。如果有一个节点
 * `out1` 刚好产出 `out1.blocked` / `out1.choice_reason` / `out1.text`，
 * 形状与 `result` 完全一致，就应该允许：
 *
 *     from:
 *       result: out1          # 整块
 *
 * ## 语法
 *
 * `from` 的 value 有两种形态：
 *
 *   `a.b.c`   某个具体字段（现有行为）
 *   `out1`    某个**节点 id**（不带点）→ 展开成它的全部输出
 *
 * 判断规则：value 不含 `.` 时，先看它是不是某个节点 id。是 → 整块展开；
 * 不是 → 当作顶层字段名（`seed.go` 这类也带点，不会有歧义）。
 *
 * ## 展开规则
 *
 * 把 `out1.a.b` 映射到 `<目标前缀>.a.b` —— **保留最后一段路径的结构**。
 *
 *   from: { "result": "out1" }
 *   out1 产出：out1.blocked, out1.choice_reason, derived.text
 *              ↓
 *   result.blocked       ← out1.blocked
 *   result.choice_reason ← out1.choice_reason
 *   result.text          ← 不匹配（derived.text 不属于 out1）
 *
 * 只取**属于该节点**的字段（前缀 `out1.`），所以 `derived.text` 不会被误纳入。
 */

/** 整块赋值的描述。 */
export interface BlockAssignment {
  /** `from` 里的键 —— 目标前缀（如 `result`）。 */
  readonly target: string;
  /** 源节点 id（如 `out1`）。 */
  readonly sourceNode: string;
}

/** 判断一个 from value 是否是「整块赋值」（不带点 → 可能是节点 id）。 */
export function isBlockRef(value: string): boolean {
  const v = value.trim();
  return v.length > 0 && !v.includes(".");
}

/**
 * 展开整块赋值。
 *
 * @param assignments  `from` 里的原始映射
 * @param nodeIds      flow 里全部节点 id（用于判断 value 是不是节点）
 * @param producedOf   给定节点 id → 它产出的全部字段路径
 * @returns 展开后的扁平字段映射 + 无法展开的错误
 */
export function expandBlocks(
  assignments: Record<string, string>,
  nodeIds: ReadonlySet<string>,
  producedOf: (nodeId: string) => readonly string[],
): {
  readonly flat: Record<string, string>;
  /** 块赋值但源节点没产出任何字段 —— 通常是写错了节点 id。 */
  readonly errors: readonly string[];
  /** 成功展开的块（用于错误信息与 UI 展示）。 */
  readonly blocks: readonly BlockAssignment[];
} {
  const flat: Record<string, string> = {};
  const errors: string[] = [];
  const blocks: BlockAssignment[] = [];

  for (const [target, value] of Object.entries(assignments)) {
    const v = value.trim();

    /* 带点 → 普通字段路径（如 `genPlanning.blocked`），原样保留 */
    if (v.includes(".")) {
      flat[target] = v;
      continue;
    }

    /* 不带点但也不是节点 id → 当作顶层字段名（如 `text`） */
    if (!nodeIds.has(v)) {
      flat[target] = v;
      continue;
    }

    /* 是节点 id → 整块展开 */
    const produced = producedOf(v);
    if (produced.length === 0) {
      errors.push(
        `节点 ${v} 没有产出任何字段，无法整块赋给 ${target} ——` +
          ` 检查节点 id 是否写错，或该节点是否真的产出字段`,
      );
      continue;
    }

    blocks.push({ target, sourceNode: v });

    /*
     * 取属于该节点的字段（前缀 `v.`），把前缀换成目标。
     *
     *   out1.blocked → result.blocked
     *   out1.a.b     → result.a.b
     *
     * 保留下标/子路径，所以嵌套结构也能整块搬过去。
     */
    const prefix = `${v}.`;
    let matched = 0;
    for (const f of produced) {
      if (!f.startsWith(prefix)) continue;
      const rest = f.slice(prefix.length);
      flat[`${target}.${rest}`] = f;
      matched++;
    }
    if (matched === 0) {
      errors.push(
        `节点 ${v} 的产出里没有以 \`${v}.\` 开头的字段（实际产出：${produced.join(", ")}）——` +
          ` 整块赋值要求源节点的字段都以自己的 id 为前缀（这是默认行为，除非用了 to 改写）`,
      );
    }
  }

  return { flat, errors, blocks };
}
