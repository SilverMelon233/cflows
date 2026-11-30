/**
 * **字段路径解析**：类型表 → 沿路径下钻。
 *
 * ## 类型表从哪来
 *
 * 只有一处权威：`checkFlow` 的不动点推导（`TypeEnv.fixpoint`）。
 * 它的收敛结果在 `lowerFlow` 时冻结进 `StoredFlow.fieldTypes`，
 * 运行期直接读 —— 引擎**不再自己推导**。
 *
 * 早先这里还有一份 `collectFieldTypes`：引擎层单遍扫描、按节点顺序、
 * 无类型变量、无不动点。它与 checker 并存，对同一份 flow 会给出不同结论：
 *
 *     b = [];            ← checker 从 output.tags 反推 array<str>
 *     output.tags = b;     单遍扫描时 b 还没被约束，报「元素类型未定」
 *
 * 两套推导必然漂移，已删除。
 *
 * 本文件只剩**只读**工具：路径解析、形状比较、类型名。
 */

import type { FieldType } from "./field-type.js";
import { normalizeIndexPath, typeAtPathTolerant } from "./field-path.js";

/** 本文件内部用短名（re-export 见文件末尾）。 */
const typeAtPath = typeAtPathTolerant;

/**
 * 按点路径下钻取类型 —— 实现已下移到 `field-path.ts`（避免与 type-env 循环依赖），
 * 这里只做 re-export，既有调用方无需改动。
 */
export { typeAtPathTolerant as typeAtPath } from "./field-path.js";

/**
 * 「这个字段的类型解析不出来」的标记（写在 `FieldType.description` 里）。
 *
 * materialize 对模板里引用但类型表里找不到的字段，用这个占位把它**塞进
 * inputs** —— 目的不是给类型，而是让 compile 能看见这个引用并报
 * `unknown-field`。跳过它会导致漏报（实测 `{{不存在的字段}}` 不报错）。
 *
 * compile 见到这个标记时：**只做存在性检查，跳过类型比对**。
 */
export const UNRESOLVED = "__unresolved__";

export interface FlowContract {
  readonly input: FieldType;
  readonly output: Record<string, FieldType>;
}

/**
 * 在类型表里解析一个字段路径（支持「根字段 + 下钻」）。
 *
 * 返回 null 表示字段不存在。
 */
export function resolveInTable(
  types: ReadonlyMap<string, FieldType>,
  rawField: string,
): FieldType | null {
  /*
   * `facts[0].title` → `facts.0.title`。
   *
   * 下标语法与点分路径在**类型层**是同一件事（都是「沿容器下钻」），
   * 所以入口处归一一次，后面只谈点分路径。
   */
  const field = normalizeIndexPath(rawField);

  /* 先试完整路径作为直接键（多数情况就是它） */
  const direct = types.get(field);
  if (direct) return direct;

  /* 否则按最长前缀找根字段，再下钻 */
  const parts = field.split(".");
  for (let i = parts.length - 1; i > 0; i--) {
    const prefix = parts.slice(0, i).join(".");
    const root = types.get(prefix);
    if (!root) continue;
    return typeAtPath(root, parts.slice(i).join("."));
  }
  return null;
}

/* ═══════════════ FieldType 层的比较 / 域 / 可空 ═══════════════ */

/**
 * 判断两个类型是否「同形」，**忽略 nullish**。
 *
 * 这是编译期「同一字段的多个生产者类型必须一致」用的比较。
 * 只忽略最外层的 nullish —— 内部字段的可空性是真实结构差异。
 */
export function sameShape(
  a: FieldType,
  b: FieldType,
  /**
   * 是否忽略**本层**的 nullish。
   *
   * 顶层调用时传 `true`（调用方通常已用 `ignoreNullishField` 剥过一层，
   * 或明确表示「可空 vs 非空」不算差异）；
   * **递归到子字段时传 `false`** —— 内层的可空性是真实的结构差异：
   *
   *     { a: str }  与  { a: str? }  是不同的类型（前者保证有值）
   *
   * 早期实现一律忽略 nullish，导致这两种被误判为同形。
   */
  ignoreNullishHere = true,
): boolean {
  if (a.kind !== b.kind) return false;
  if (!ignoreNullishHere && (a.nullish === true) !== (b.nullish === true)) return false;
  switch (a.kind) {
    case "str":
    case "int":
    case "float":
    case "bool":
      return true;
    case "enum": {
      const bb = b as Extract<FieldType, { kind: "enum" }>;
      return (
        a.values.length === bb.values.length &&
        a.values.every((v) => bb.values.includes(v))
      );
    }
    case "array":
      return sameShape(a.items, (b as Extract<FieldType, { kind: "array" }>).items, false);
    case "object": {
      const bb = b as Extract<FieldType, { kind: "object" }>;
      const ak = Object.keys(a.fields);
      const bk = Object.keys(bb.fields);
      if (ak.length !== bk.length) return false;
      return ak.every((k) => {
        const av = a.fields[k];
        const bv = bb.fields[k];
        return av !== undefined && bv !== undefined && sameShape(av, bv, false);
      });
    }
  }
}

/** 去掉最外层的 nullish（用于「可空 vs 非空」宽容比对）。 */
export function ignoreNullishField(t: FieldType): FieldType {
  if (t.nullish !== true) return t;
  const { nullish: _drop, ...rest } = t;
  return rest as FieldType;
}

/**
 * FieldType 的规范字符串（用于报错信息与类型一致性比较）。
 *
 * 序列化成稳定的 JSON 形状，去掉 description（纯注释）。
 */
export function canonicalField(t: FieldType): string {
  return JSON.stringify(canonicalize(t));
}

function canonicalize(t: FieldType): unknown {
  const drop = (o: Record<string, unknown>) => {
    delete o["description"];
    return o;
  };
  switch (t.kind) {
    case "str":
    case "int":
    case "float":
    case "bool":
      return drop({ kind: t.kind, ...(t.nullish ? { nullish: true } : {}) });
    case "enum":
      return drop({
        kind: "enum",
        values: [...t.values].sort(),
        ...(t.nullish ? { nullish: true } : {}),
      });
    case "array":
      return drop({
        kind: "array",
        items: canonicalize(t.items),
        ...(t.nullish ? { nullish: true } : {}),
      });
    case "object": {
      const fields: Record<string, unknown> = {};
      for (const k of Object.keys(t.fields).sort()) {
        fields[k] = canonicalize(t.fields[k]!);
      }
      return drop({
        kind: "object",
        fields,
        ...(t.nullish ? { nullish: true } : {}),
      });
    }
  }
}

/** 类型的可读名（`str` / `array<str>` / `{a,b}` …）。 */
export function fieldKindName(t: FieldType): string {
  switch (t.kind) {
    case "str":
      return "str";
    case "int":
      return "int";
    case "float":
      return "float";
    case "bool":
      return "bool";
    case "enum":
      return `enum(${t.values.join("|")})`;
    case "array":
      return `array<${fieldKindName(t.items)}>`;
    case "object":
      return `{${Object.keys(t.fields)
        .sort()
        .map((k) => `${k}: ${fieldKindName(t.fields[k]!)}`)
        .join(", ")}}`;
  }
}
