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
import { normalizeIndexPath, derivedAtPath } from "./field-path.js";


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
): FieldType | null;
export function resolveInTable(
  types: ReadonlyMap<string, import("./field-type.js").DerivedType>,
  rawField: string,
): import("./field-type.js").DerivedType | null;
export function resolveInTable(
  types: ReadonlyMap<string, FieldType | import("./field-type.js").DerivedType>,
  rawField: string,
): FieldType | import("./field-type.js").DerivedType | null {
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
    return derivedAtPath(root, parts.slice(i).join("."));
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
  a: FieldType | import("./field-type.js").DerivedType,
  b: FieldType | import("./field-type.js").DerivedType,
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
  /* 类型变量：同一 id 视为同形；否则不同（等价于「尚未确定」） */
  if (a.kind === "typevar") return b.kind === "typevar" && a.id === b.id;
  if (!ignoreNullishHere && (a.nullish === true) !== ((b as { nullish?: boolean }).nullish === true)) return false;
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

/**
 * 是否是标量类型（str / int / float / bool / enum）。
 *
 * 各处原先各写一份（builtin-fns 的 isScalarKind、cond-check 的字符串版、
 * template-render 的 isScalarFieldType）—— 统一到这里。
 */
export function isScalarType(kind: string): boolean {
  return kind === "str" || kind === "int" || kind === "float" || kind === "bool" || kind === "enum";
}

/**
 * 标量排序键比较（`sort` / `sortBy` 共用）。
 *
 * 数字按数值、字符串按字典序、布尔 false<true；其余视为相等（保持稳定）。
 */
export function compareScalarKeys(a: unknown, b: unknown): number {
  if (typeof a === "number" && typeof b === "number") return a - b;
  if (typeof a === "string" && typeof b === "string") return a < b ? -1 : a > b ? 1 : 0;
  if (typeof a === "boolean" && typeof b === "boolean") return a === b ? 0 : a ? 1 : -1;
  return 0;
}

/** 去掉最外层的 nullish（用于「可空 vs 非空」宽容比对）。 */
export function ignoreNullishField(t: FieldType): FieldType {
  if (t.nullish !== true) return t;
  const { nullish: _drop, ...rest } = t;
  return rest as FieldType;
}

/**
 * **类型兼容判断的统一策略** —— 四处调用点各有不同的放宽口径，
 * 但核心是同一判断。以前各写一份（`argAccepts` / `elementsCompatible` /
 * template-check 的 `accepts` / `sameShape`），规则相近却分散，改一处容易
 * 漏另一处。这里收成一个 `compatible(got, want, policy)`。
 *
 * 三套策略：
 *
 *   COMPAT_ARGUMENT        函数实参（方向性：int→float 可，float→int 不可；
 *                          对象逐字段，want 的字段必须都存在）
 *   COMPAT_ELEMENT_COEXIST 数组元素能否共存（数值双向：int 与 float 可混用）
 *   COMPAT_HELPER_ARG      模板 helper 实参（宽：got 可空一律放行；只比 kind，
 *                          对象内字段不查 —— helper 自己兜）
 */
export interface CompatPolicy {
  /** 数值放宽方向：`widen` 只允许 int→float；`either` 双向（int↔float）。 */
  readonly numeric: "widen" | "either";
  /**
   * 同 kind 下的结构比较深度：
   *
   *   `fields`  对象逐字段（want 的字段必须都存在、递归比），数组递归
   *   `exact`   严格同形（`sameShape`：字段集 / enum 取值集完全相等）
   *   `kind`    只比 kind（数组元素仍递归；对象/枚举细节不管）
   */
  readonly structural: "fields" | "exact" | "kind";
  /**
   * nullish 处理：
   *
   *   `ignore`             两端顶层都忽略 nullish（按非空比较）
   *   `accept-got-nullish` got 可空 → 直接通过（helper 自己处理 null）
   */
  readonly nullish: "ignore" | "accept-got-nullish";
}

export const COMPAT_ARGUMENT: CompatPolicy = {
  numeric: "widen",
  structural: "fields",
  nullish: "ignore",
};

export const COMPAT_ELEMENT_COEXIST: CompatPolicy = {
  numeric: "either",
  structural: "exact",
  nullish: "ignore",
};

export const COMPAT_HELPER_ARG: CompatPolicy = {
  numeric: "either",
  structural: "kind",
  nullish: "accept-got-nullish",
};

/** 按策略判断 `got` 能否充当 `want`（方向性：got 是传入值，want 是期望）。 */
export function compatible(got: FieldType, want: FieldType, policy: CompatPolicy): boolean {
  if (policy.nullish === "accept-got-nullish" && got.nullish === true) return true;

  const g = policy.nullish === "ignore" ? ignoreNullishField(got) : got;
  const w = policy.nullish === "ignore" ? ignoreNullishField(want) : want;

  /* 数值放宽 */
  if (g.kind !== w.kind) {
    const gNum = g.kind === "int" || g.kind === "float";
    const wNum = w.kind === "int" || w.kind === "float";
    if (policy.numeric === "either" && gNum && wNum) return true;
    if (policy.numeric === "widen" && w.kind === "float" && gNum) return true;
    return false;
  }

  if (policy.structural === "kind") {
    /* 只比 kind；数组元素仍递归（`array<object>` vs `array<str>` 还是要抓） */
    if (g.kind === "array" && w.kind === "array") {
      return compatible(g.items, w.items, policy);
    }
    return true;
  }

  if (policy.structural === "exact") {
    return sameShape(g, w);
  }

  /* structural === "fields"：同 kind，对象逐字段、数组递归，其余同形 */
  if (g.kind === "array" && w.kind === "array") {
    return compatible(g.items, w.items, policy);
  }
  if (g.kind === "object" && w.kind === "object") {
    for (const [k, wf] of Object.entries(w.fields)) {
      const gf = g.fields[k];
      if (!gf) return false;
      if (!compatible(gf, wf, policy)) return false;
    }
    return true;
  }
  return sameShape(g, w);
}

/**
 * **函数实参兼容性**：`got`（实际传入的值类型）能否喂给 `want`（声明的参数类型）。
 *
 * 等价于 `compatible(got, want, COMPAT_ARGUMENT)` —— 保留此名作为语义化入口。
 * int 可传 float（30 → z.number()）；float 不能传 int（会丢精度）。
 */
export function argAccepts(got: FieldType, want: FieldType): boolean {
  return compatible(got, want, COMPAT_ARGUMENT);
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

/** 类型的可读名（`str` / `array<str>` / `{a,b}` …）。接受推导期类型（含类型变量）。 */
export function fieldKindName(t: FieldType | import("./field-type.js").DerivedType): string {
  if (t.kind === "typevar") return `?${t.id}`;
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

/* ═══════════════ 端点展示：gron 风格的行 ═══════════════ */

/**
 * 字段类型 → 展示文本。
 *
 * 比 `typeToSrc` 更紧凑（那是给 `.flow` 源码用的类型语法，
 * `enum("a","b")` 那种），面向「人读端点字段」的场景。
 */
export function displayType(t: FieldType): string {
  const base = ((): string => {
    switch (t.kind) {
      case "str":
      case "int":
      case "float":
      case "bool":
        return t.kind;
      /*
       * enum 要**写明它是 enum**，而不是只列取值。
       *
       * 只写 `"PLAN" | "COURSE"` 看起来像「str 的某两个值」，读者不知道
       * 这是个封闭集合（写别的值会被拒绝）。带上 `enum` 前缀才说明性质。
       */
      case "enum":
        return `enum(${t.values.map((v) => JSON.stringify(v)).join(" | ")})`;
      case "array":
        return `array<${displayType(t.items)}>`;
      case "object":
        return `{ ${Object.entries(t.fields)
          .map(([k, v]) => `${k}: ${displayType(v)}`)
          .join(", ")} }`;
    }
  })();
  /*
   * 可空用 `?` 后缀（`str?` / `array<str>?`），不用 `| null`。
   *
   * `| null` 会被误读成「联合类型：str 或 null」—— 那是「值可能是 null」，
   * 与「字段可缺失」（nullish 同时涵盖 undefined）不是一回事。`?` 是
   * 紧凑且惯用的可空标记。
   */
  return t.nullish ? `${base}?` : base;
}

/** 一个端点的展示行（gron 风格）。 */
export interface FieldLine {
  /** 完整路径（`input.facts[0].id`）。 */
  readonly path: string;
  /** 类型文本。 */
  readonly type: string;
  /** 示例值（已格式化成源码文本，如 `"601674"` / `[]` / `null`）。 */
  readonly sample: string;
  /** 缩进层级（0 = 顶层字段，1+ = 展开的子字段）。 */
  readonly depth: number;
}

/**
 * 把一个字段类型展开成**按行**的展示（gron 风格）。
 *
 * ## 为什么要展开成多行
 *
 * 一个 `object` 类型的字段如果只显示 `{a: int, b: {c: str}}`，读者看不出
 * 每个子字段的类型和示例值，尤其是嵌套深的时候。gron 的做法是「每行一个
 * 叶子路径」：
 *
 *     input.scene.name      str            = "期中复习"
 *     input.scene.subjectId float          = 107
 *     input.facts[0].id     str            = "601674"
 *
 * 这样既能看到**形状**（有哪些叶子），又能看到**类型**和**长什么样**。
 *
 * ## 展开规则
 *
 *   object  展开成子字段（depth + 1）
 *   array   展开成 **1 个元素**（`[0]`）—— 展示形状就够，不必给 3 条一样的数据
 *   nullish 给 `null` 作为示例（最省事，且对空值是真实情况）
 *
 * @param base  路径前缀（`input` / `output`）
 * @param t     类型
 * @param depth 起始缩进
 */
export function fieldLines(base: string, t: FieldType, depth = 0): FieldLine[] {
  const out: FieldLine[] = [];

  /* 可空 → 直接给 null 示例，不再往下展开（否则示例值自相矛盾） */
  if (t.nullish) {
    out.push({ path: base, type: displayType(t), sample: "null", depth });
    return out;
  }

  if (t.kind === "object") {
    const entries = Object.entries(t.fields);
    if (entries.length === 0) {
      out.push({ path: base, type: displayType(t), sample: "{}", depth });
      return out;
    }
    for (const [k, v] of entries) out.push(...fieldLines(`${base}.${k}`, v, depth + 1));
    return out;
  }

  if (t.kind === "array") {
    /*
     * 数组：先给一行 `[]`（表示它是空数组），再展开**一个**元素展示形状。
     *
     * 元素行的 depth 与当前行**相同**，而不是 +1 —— 因为 `[0]` 展开的是
     * 「这个数组装的是什么」，视觉上与数组本身平级更易读：
     *
     *     input.facts              array<{...}>   = []
     *     input.facts[0].id        str             = ""
     *
     * （`[0]` 已经表达了层级，再缩进就多此一举。）
     */
    out.push({ path: `${base}`, type: displayType(t), sample: "[]", depth });
    out.push(...fieldLines(`${base}[0]`, t.items, depth));
    return out;
  }

  out.push({ path: base, type: displayType(t), sample: sampleOf(t), depth });
  return out;
}

/** 标量类型的示例值（源码文本）。 */
function sampleOf(t: FieldType): string {
  switch (t.kind) {
    case "str":
      return '""';
    case "int":
    case "float":
      return "0";
    case "bool":
      return "false";
    case "enum":
      return JSON.stringify(t.values[0] ?? "");
    case "array":
      return "[]";
    case "object":
      return "{}";
  }
}
