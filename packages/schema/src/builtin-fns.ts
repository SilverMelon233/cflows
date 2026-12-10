/**
 * 语言内建函数 —— 与 `<>` / `++` **同一层**，不走 helper 注册表。
 *
 * ## 什么是「内建函数」
 *
 * 三个层次必须分清：
 *
 *   **算子**（`schema/cond.ts` 的 `OPS`）
 *     只能出现在 **if 条件**里。有 z3 编码 → 能进覆盖证明。
 *     例：`n > 0`、`docs elementOf ("a")`、`docs isEmpty`
 *
 *   **内建函数**（本文件）
 *     只能出现在**值位置**（赋值右侧、模板插值）。
 *     **没有** z3 编码 → 不能进条件，但结果可以赋给字段。
 *     例：`n = len(docs)`、`ok = docs subsetOf ("a","b")`
 *
 *   **helper**（`@cflows/cflows-helpers`）
 *     只能出现在**模板** `${...}` 里。既不进条件也不能赋值。
 *
 * ## 为什么 subsetOf 从算子降级到这里
 *
 * 它原本是算子，但 `encode: () => null` —— 字面量形态**根本不可编码**，
 * 意味着用它做条件的分支在覆盖证明里被视为「永不执行」，会误报
 * not-exhaustive。降级成函数后：
 *
 *   ok = docs subsetOf ("a","b")     ← 值位置，能赋值
 *   if ok { ... }                     ← ok 是 bool 字段，z3 完全可编码
 *
 * 语义更清晰，且**能进证明**。
 *
 * ## 为什么 len 也在这里
 *
 * array 在 z3 里是 set codec（成员布尔），**没有「长度」概念**，所以
 * `len` 无法编码成算子。但它是纯语言操作（不涉及业务），所以做内建
 * 函数而不是让每个项目自己注册 helper。
 */

import type { FieldType } from "./field-type.js";
import { registerName } from "./names.js";

/** 内建函数的人读文档（给编辑器「函数参考」面板用）。 */
export interface BuiltinFnDoc {
  /** 一句话说明。 */
  readonly summary: string;
  /**
   * 参数说明。`type` 是**可读类型串**（`array<T>` / `str` / `int`…），
   * 表示「期望的类型」；动态形态可写描述（如 `array<T>`）。
   */
  readonly params: readonly { readonly name: string; readonly type: string }[];
  /** 返回类型说明（可读串）。 */
  readonly returns: string;
}

/** 一个内建函数的声明。 */
export interface BuiltinFn {
  readonly name: string;
  /**
   * 返回类型。
   *
   * 多数内建返回**固定类型**（`len` → int、`subsetOf` → bool）。
   * 少数依赖实参（`last(xs)` → `xs` 的元素类型），用函数形式声明。
   *
   * 不提供时为函数 → 类型推不出，调用方按「未知」处理（不误报）。
   */
  readonly ret: FieldType | ((argTypes: readonly FieldType[]) => FieldType | null);
  /**
   * 检查实参类型是否合法；返回 null 表示通过，否则是错误说明。
   */
  readonly checkArgs: (argTypes: readonly FieldType[]) => string | null;
  /**
   * 运行期求值。
   *
   * 不要求纯 —— `now()` 每次返回不同值是**预期行为**，同一次 dispatch
   * 内多处调用得到毫秒级差异也没关系。
   *
   * 只要求：**不抛异常**（坏输入返回兜底值，如 `""` / `0` / `false`），
   * 因为内建函数在模板渲染与表达式求值里被大量直接调用，
   * 抛异常会把整条 flow 打断在一个无法预期的位置。
   */
  readonly eval: (args: readonly unknown[]) => unknown;
  /** 人读文档（可选；编辑器参考面板用）。 */
  readonly doc?: BuiltinFnDoc;
}

/** 数组元素是不是标量（`subsetOf` / `elementOf` 的共同前提）。 */
function isScalarKind(t: FieldType): boolean {
  return (
    t.kind === "str" ||
    t.kind === "int" ||
    t.kind === "float" ||
    t.kind === "bool" ||
    t.kind === "enum"
  );
}

/**
 * 标量数组排序的比较器（`sort` 用）。
 *
 * 数字按数值、字符串按字典序、布尔按 false<true；其余（类型混杂或 null）
 * 视为相等（保持稳定）。与 dsl 的 `compareKeys`（按投影键排序）口径一致。
 */
function compareScalar(a: unknown, b: unknown): number {
  if (typeof a === "number" && typeof b === "number") return a - b;
  if (typeof a === "string" && typeof b === "string") return a < b ? -1 : a > b ? 1 : 0;
  if (typeof a === "boolean" && typeof b === "boolean") return a === b ? 0 : a ? 1 : -1;
  return 0;
}

function kindName(t: FieldType | undefined): string {
  if (!t) return "未知";
  switch (t.kind) {
    case "array":
      return `array<${kindName(t.items)}>`;
    case "object":
      return `object{${Object.keys(t.fields).join(",")}}`;
    case "enum":
      return `enum(${t.values.join("|")})`;
    default:
      return t.kind;
  }
}

/* ══════════════ 时间工具 ══════════════ */

/**
 * 把实参归一成**毫秒时间戳**。
 *
 * 接受三种输入，覆盖 flow 里实际会出现的时间形态：
 *
 *   number            直接当毫秒时间戳
 *   "1714521600000"   纯数字字符串 → 当毫秒
 *   "2026-05-01 10:00:00"  无时区 → 按 `tz` 解释
 *   "2026-05-01T10:00:00+08:00"  带时区 → 按它自己的
 *
 * 解析失败返回 null（调用方给兜底值，不抛异常）。
 */
function toMillis(v: unknown, tz: string): number | null {
  if (typeof v === "number") return Number.isFinite(v) ? v : null;

  if (typeof v !== "string") return null;
  const s = v.trim();
  if (s === "") return null;

  /* 纯数字字符串 → 毫秒时间戳 */
  if (/^-?\d+$/.test(s)) {
    const n = Number(s);
    return Number.isFinite(n) ? n : null;
  }

  /*
   * `2026-05-01 10:00:00` 这种**无时区**写法：按 tz 解释。
   *
   * 做法是把它当 UTC 解析得到「假时间戳」，再减去 tz 相对 UTC 的偏移。
   * 偏移用 Intl 算出（见 offsetMinutesOf），不依赖宿主时区。
   */
  const naive = /^(\d{4})-(\d{2})-(\d{2})(?:[ T](\d{2}):(\d{2})(?::(\d{2}))?)?$/.exec(s);
  if (naive) {
    const [, y, mo, d, h, mi, sec] = naive;
    const asUtc = Date.UTC(
      Number(y), Number(mo) - 1, Number(d),
      Number(h ?? 0), Number(mi ?? 0), Number(sec ?? 0),
    );
    if (!Number.isFinite(asUtc)) return null;
    return asUtc - offsetMinutesOf(asUtc, tz) * 60_000;
  }

  /* 带时区的 ISO 串：交给 Date 自己解析 */
  const t = Date.parse(s);
  return Number.isNaN(t) ? null : t;
}

/**
 * `tz` 在某个时刻相对 UTC 的偏移（分钟）。
 *
 * 用 `Intl` 反算，而不是维护一张时区表 —— DST 也能正确。
 * `tz` 支持 IANA 名（`Asia/Shanghai`）与固定偏移（`+08:00`）。
 */
function offsetMinutesOf(utcMillis: number, tz: string): number {
  try {
    const fmt = new Intl.DateTimeFormat("en-US", {
      timeZone: tz,
      year: "numeric", month: "2-digit", day: "2-digit",
      hour: "2-digit", minute: "2-digit", second: "2-digit",
      hour12: false,
    });
    const parts = fmt.formatToParts(new Date(utcMillis));
    const pick = (t: string): number => Number(parts.find((p) => p.type === t)?.value ?? 0);
    /* `hour` 在 24 小时制下可能给出 24（午夜），归一成 0 */
    const hour = pick("hour") % 24;
    const asUtc = Date.UTC(
      pick("year"), pick("month") - 1, pick("day"),
      hour, pick("minute"), pick("second"),
    );
    return Math.round((asUtc - utcMillis) / 60_000);
  } catch {
    return 0; /* 时区名非法 → 当 UTC，不抛 */
  }
}

/** 一次 `Intl` 调用取齐格式化所需的全部部件。 */
function timeParts(ms: number, tz: string, locale: string): Record<string, string> {
  const out: Record<string, string> = {};
  try {
    const fmt = new Intl.DateTimeFormat(locale, {
      timeZone: tz,
      year: "numeric", month: "2-digit", day: "2-digit",
      hour: "2-digit", minute: "2-digit", second: "2-digit",
      weekday: "long", hour12: false,
    });
    for (const p of fmt.formatToParts(new Date(ms))) out[p.type] = p.value;
  } catch {
    /* 非法 tz / locale → 返回空部件，调用方拼出空串 */
  }

  /*
   * 长/短名称需要**单独的 Intl 调用** —— 同一次调用里不能既要求
   * `weekday: "long"` 又要求 `"short"`。月份同理。
   */
  try {
    out["weekdayShort"] = new Intl.DateTimeFormat(locale, {
      timeZone: tz,
      weekday: "short",
    }).format(new Date(ms));
  } catch {
    /* ignore */
  }
  try {
    out["monthLong"] = new Intl.DateTimeFormat(locale, {
      timeZone: tz,
      month: "long",
    }).format(new Date(ms));
  } catch {
    /* ignore */
  }
  try {
    out["monthShort"] = new Intl.DateTimeFormat(locale, {
      timeZone: tz,
      month: "short",
    }).format(new Date(ms));
  } catch {
    /* ignore */
  }

  out["hour"] = String(Number(out["hour"] ?? 0) % 24).padStart(2, "0");
  return out;
}

/** 当天是星期几（0=周日）。 */
function weekdayIndex(ms: number, tz: string): number {
  const p = timeParts(ms, tz, "en-US");
  const names = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
  const long = p["weekday"] ?? "";
  const i = names.findIndex((n) => long.startsWith(n));
  return i < 0 ? 0 : i;
}

/**
 * 内建函数表。
 *
 * ## 收录标准
 *
 * 只收**纯语言操作**——不涉及任何业务概念，任何项目都用得上：
 *
 *   len        长度（数组/字符串/对象）
 *   subsetOf   子集判断 ← 从算子降级而来
 *
 * ## 刻意不收的
 *
 *   trim / lower / upper / join …   → 这些留给 helper（模板层）或 stdlib 包
 *   profileBasic / courseStats …    → 业务语义，必须在宿主的 helper 里
 */
export const BUILTIN_FNS: Record<string, BuiltinFn> = {
  /**
   * `len(v)` —— 长度。
   *
   *   array<T>  → 元素个数
   *   str       → 字符数
   *   object    → 字段个数
   *
   * 其他类型（数值/布尔/null）编译期拒绝。
   */
  len: {
    name: "len",
    ret: { kind: "int" },
    doc: {
      summary: "长度：数组元素个数 / 字符串字符数 / 对象字段数",
      params: [{ name: "v", type: "array<T> | str | object" }],
      returns: "int",
    },
    checkArgs: (ts) => {
      if (ts.length !== 1) return `len 需要 1 个参数，实际 ${ts.length} 个`;
      const t = ts[0]!;
      const ok =
        t.kind === "array" ||
        t.kind === "str" ||
        t.kind === "object" ||
        /* 可空容器也允许：null 当 0 */
        t.nullish === true;
      return ok ? null : `len 只接受 array / str / object，实际是 ${kindName(t)}`;
    },
    eval: ([v]) => {
      if (Array.isArray(v)) return v.length;
      if (typeof v === "string") return v.length;
      if (v && typeof v === "object") return Object.keys(v).length;
      return 0;
    },
  },

  /**
   * `xs subsetOf allowed` —— `xs` 的每个元素都在 `allowed` 里。
   *
   * 从算子降级而来（原 `OPS.subsetOf` 的 `encode` 返回 null，
   * 做条件时覆盖证明会失效）。
   *
   * 空数组是任何集合的子集（数学惯例）→ `[] subsetOf (...) === true`。
   */
  subsetOf: {
    name: "subsetOf",
    ret: { kind: "bool" },
    doc: {
      summary: "子集判断：第一个数组的每个元素都在第二个数组里",
      params: [
        { name: "xs", type: "array<scalar>" },
        { name: "allowed", type: "array<scalar>" },
      ],
      returns: "bool",
    },
    checkArgs: (ts) => {
      if (ts.length !== 2) return `subsetOf 需要 2 个参数（子集, 允许集合），实际 ${ts.length} 个`;
      const [a, b] = ts as [FieldType, FieldType];
      if (a.kind !== "array" || !isScalarKind(a.items)) {
        return `subsetOf 的第一个参数必须是标量数组，实际是 ${kindName(a)}`;
      }
      if (b.kind !== "array" || !isScalarKind(b.items)) {
        return `subsetOf 的第二个参数必须是标量数组，实际是 ${kindName(b)}`;
      }
      /* 元素类型必须一致 —— 与 `++` 的规则对齐（拒绝隐式转换） */
      if (a.items.kind !== b.items.kind) {
        return `subsetOf 两侧元素类型必须一致：${kindName(a.items)} vs ${kindName(b.items)}`;
      }
      return null;
    },
    eval: ([xs, allowed]) => {
      if (!Array.isArray(xs) || !Array.isArray(allowed)) return false;
      const set = new Set(allowed.map((x) => JSON.stringify(x)));
      return xs.every((e) => set.has(JSON.stringify(e)));
    },
  },

  /* ══════════════ 字符串原子 ══════════════ */

  /**
   * `trim(v)` —— 去掉首尾空白。
   *
   * 非字符串返回 `""`（与业务 helper 的兜底一致）。
   */
  trim: {
    name: "trim",
    ret: { kind: "str" },
    doc: {
      summary: "去掉字符串首尾空白",
      params: [{ name: "s", type: "str" }],
      returns: "str",
    },
    checkArgs: (ts) =>
      ts.length !== 1
        ? `trim 需要 1 个参数，实际 ${ts.length} 个`
        : ts[0]!.kind === "str" || ts[0]!.nullish === true
          ? null
          : `trim 只接受 str，实际是 ${kindName(ts[0])}`,
    eval: ([v]) => (typeof v === "string" ? v.trim() : ""),
  },

  /**
   * `join(list, sep)` —— 拼接数组。
   *
   * 跳过 `null` / `undefined` / `""` 元素（模板里空字段很常见，
   * 留着会拼出 `a, , b`）。
   */
  join: {
    name: "join",
    ret: { kind: "str" },
    doc: {
      summary: "把数组用分隔符拼成字符串（跳过 null/空串）",
      params: [
        { name: "list", type: "array<scalar>" },
        { name: "sep", type: "str?（默认 \", \"）" },
      ],
      returns: "str",
    },
    checkArgs: (ts) => {
      if (ts.length < 1 || ts.length > 2) return `join 需要 1~2 个参数，实际 ${ts.length} 个`;
      if (ts[0]!.kind !== "array") return `join 的第一个参数必须是数组，实际是 ${kindName(ts[0])}`;
      if (ts.length === 2 && ts[1]!.kind !== "str") {
        return `join 的第二个参数必须是 str，实际是 ${kindName(ts[1])}`;
      }
      return null;
    },
    eval: ([list, sep]) => {
      if (!Array.isArray(list)) return "";
      const d = typeof sep === "string" ? sep : ", ";
      return list.filter((x) => x !== null && x !== undefined && x !== "").join(d);
    },
  },

  /**
   * `oneline(v)` —— 多行文本压成一行。
   *
   * 逐行 trim、丢掉空行、**直接相连**（不插空格）。
   *
   * 为什么不插空格：中文排版里换行通常只是排版，插空格会变成
   * 「理解您的担心 我们一步步来」这种别扭的间隔。需要空格时
   * 自己显式写。
   */
  oneline: {
    name: "oneline",
    ret: { kind: "str" },
    doc: {
      summary: "多行文本压成一行（逐行 trim、丢空行、直接相连）",
      params: [{ name: "s", type: "str" }],
      returns: "str",
    },
    checkArgs: (ts) =>
      ts.length !== 1
        ? `oneline 需要 1 个参数，实际 ${ts.length} 个`
        : ts[0]!.kind === "str" || ts[0]!.nullish === true
          ? null
          : `oneline 只接受 str，实际是 ${kindName(ts[0])}`,
    eval: ([v]) =>
      typeof v === "string"
        ? v.split("\n").map((x) => x.trim()).filter(Boolean).join("")
        : "",
  },

  /* ══════════════ 集合原子 ══════════════ */

  /**
   * `slice(arr, start, end)` —— 数组切片（**函数形式**）。
   *
   * 与切片语法 `arr[start:end]` 语义相同（`end` 不含、负数从末尾、越界截断），
   * 但 `start`/`end` 可以是**任意整数表达式**（如 `findIndex` 的结果）。
   *
   * 语法 `arr[i-5:i+5]` 的下标也支持表达式，但只认 `expr` 且不能省略两端之一；
   * 函数形式更统一，且能只给 start/end 中的一个：
   *
   *     mid = findIndex(plans, .startTime >= now())
   *     near = slice(plans, mid - 5, mid + 6)
   *
   * 返回类型跟随实参元素类型（`slice(array<T>) → array<T>`）。
   */
  slice: {
    name: "slice",
    ret: (ts) => {
      const t = ts[0];
      return t && t.kind === "array" ? t : null;
    },
    doc: {
      summary: "数组切片（end 不含、负数从末尾、越界截断），start/end 可为动态整数",
      params: [
        { name: "arr", type: "array<T>" },
        { name: "start", type: "int?（默认 0）" },
        { name: "end", type: "int?（默认到末尾）" },
      ],
      returns: "array<T>",
    },
    checkArgs: (ts) => {
      if (ts.length < 1 || ts.length > 3) return `slice 需要 1~3 个参数（数组[, start[, end]]），实际 ${ts.length} 个`;
      if (ts[0]!.kind !== "array") return `slice 的第一个参数必须是数组，实际是 ${kindName(ts[0])}`;
      for (let i = 1; i < ts.length; i++) {
        const t = ts[i]!;
        /* start/end 允许 int，也允许缺省（null 表示该端不限制） */
        if (t.kind !== "int" && t.nullish !== true) {
          return `slice 的第 ${i + 1} 个参数必须是 int，实际是 ${kindName(t)}`;
        }
      }
      return null;
    },
    eval: ([arr, s, e]) => {
      if (!Array.isArray(arr)) return [];
      const n = arr.length;
      const norm = (v: unknown, dflt: number): number => {
        if (typeof v !== "number" || !Number.isInteger(v)) return dflt;
        return v < 0 ? Math.max(0, n + v) : v;
      };
      const start = Math.min(Math.max(norm(s, 0), 0), n);
      const end = Math.min(Math.max(norm(e, n), 0), n);
      return start >= end ? [] : arr.slice(start, end);
    },
  },

  /**
   * `last(list)` —— 最后一个元素（空数组返回 null）。
   *
   * 返回类型**跟着实参走**：`last(array<int>)` → `int?`。
   * 这是 `ret` 用函数形式的唯一原因 —— 它没法静态声明。
   */
  last: {
    name: "last",
    ret: (ts) => {
      const t = ts[0];
      if (!t || t.kind !== "array") return null;
      return { ...t.items, nullish: true };
    },
    doc: {
      summary: "最后一个元素（空数组返回 null）；可接 .field 投影",
      params: [{ name: "list", type: "array<T>" }],
      returns: "T?",
    },
    checkArgs: (ts) =>
      ts.length !== 1
        ? `last 需要 1 个参数，实际 ${ts.length} 个`
        : ts[0]!.kind === "array"
          ? null
          : `last 只接受数组，实际是 ${kindName(ts[0])}`,
    eval: ([v]) => (Array.isArray(v) && v.length > 0 ? v[v.length - 1] : null),
  },

  /**
   * `sort(xs)` —— 标量数组排序（升序）。
   *
   * 只支持标量元素（str/int/float/bool）。数字按数值、字符串按字典序。
   * 与 `sortBy(xs, .field)` 的区别：`sortBy` 作用于 **object 数组**并按
   * 投影键排序；`sort` 作用于**标量数组**直接排元素自身。
   *
   *     tags = sort(filter(input.tags, it != ""))
   */
  sort: {
    name: "sort",
    ret: (ts) => {
      const t = ts[0];
      return t && t.kind === "array" ? t : null;
    },
    doc: {
      summary: "标量数组升序排序（数字按大小、字符串按字典序）；object 数组用 sortBy",
      params: [{ name: "xs", type: "array<scalar>" }],
      returns: "array<scalar>",
    },
    checkArgs: (ts) => {
      if (ts.length !== 1) return `sort 需要 1 个参数，实际 ${ts.length} 个`;
      const t = ts[0]!;
      if (t.kind !== "array") return `sort 只接受数组，实际是 ${kindName(t)}`;
      if (!isScalarKind(t.items)) {
        return `sort 只接受标量数组（str/int/float/bool），元素是 ${kindName(t.items)}；object 数组用 sortBy(xs, .field)`;
      }
      return null;
    },
    eval: ([v]) => {
      if (!Array.isArray(v)) return [];
      /* 数字与字符串分别比较；其余保持原序（稳定，拷贝不原地改） */
      return [...v].sort(compareScalar);
    },
  },

  /**
   * `unique(xs)` —— 标量数组去重（保留首次出现的顺序）。
   *
   * 用 JSON 值做键 —— 对标量（str/int/float/bool）足够精确。
   */
  unique: {
    name: "unique",
    ret: (ts) => {
      const t = ts[0];
      return t && t.kind === "array" ? t : null;
    },
    doc: {
      summary: "标量数组去重（保留首次出现顺序）",
      params: [{ name: "xs", type: "array<scalar>" }],
      returns: "array<scalar>",
    },
    checkArgs: (ts) => {
      if (ts.length !== 1) return `unique 需要 1 个参数，实际 ${ts.length} 个`;
      const t = ts[0]!;
      if (t.kind !== "array") return `unique 只接受数组，实际是 ${kindName(t)}`;
      if (!isScalarKind(t.items)) {
        return `unique 只接受标量数组，元素是 ${kindName(t.items)}`;
      }
      return null;
    },
    eval: ([v]) => {
      if (!Array.isArray(v)) return [];
      const seen = new Set<string>();
      const out: unknown[] = [];
      for (const x of v) {
        const k = JSON.stringify(x);
        if (!seen.has(k)) {
          seen.add(k);
          out.push(x);
        }
      }
      return out;
    },
  },

  /**
   * `includes(xs, v)` —— 标量数组是否包含某值。
   *
   *     ok = includes(["a", "b"], "a")   # true
   */
  includes: {
    name: "includes",
    ret: { kind: "bool" },
    doc: {
      summary: "标量数组是否包含某值",
      params: [
        { name: "xs", type: "array<scalar>" },
        { name: "v", type: "scalar（与元素同类型）" },
      ],
      returns: "bool",
    },
    checkArgs: (ts) => {
      if (ts.length !== 2) return `includes 需要 2 个参数（数组, 值），实际 ${ts.length} 个`;
      const [arr, v] = ts as [FieldType, FieldType];
      if (arr.kind !== "array") return `includes 的第一个参数必须是数组，实际是 ${kindName(arr)}`;
      if (!isScalarKind(arr.items)) {
        return `includes 只接受标量数组，元素是 ${kindName(arr.items)}`;
      }
      /* 值的类型应与元素类型一致（允许 nullish 兼容） */
      if (v.kind !== arr.items.kind && v.nullish !== true) {
        return `includes 的第二个参数类型应与元素一致：${kindName(arr.items)} vs ${kindName(v)}`;
      }
      return null;
    },
    eval: ([arr, v]) => {
      if (!Array.isArray(arr)) return false;
      return arr.some((x) => x === v);
    },
  },

  /* ══════════════ 时间 ══════════════ */

  /**
   * `now()` —— 当前 **Unix 毫秒时间戳**。
   *
   * ## 为什么是毫秒数而不是格式化字符串
   *
   * 时间戳是**时区无关**的。格式化时才需要时区 —— 同一个时间戳
   * 可以按 `Asia/Shanghai`、`UTC`、`America/New_York` 各渲染一次。
   * 返回字符串会把时区固化进去，信息就丢了。
   *
   * ## 非纯是预期的
   *
   * 同一次 dispatch 内多处调用 `now()` 会得到**毫秒级不同**的值。
   * 这是允许的 —— 例如 `now() >= start && now() <= end` 理论上可能在
   * 两次调用的间隙跨过边界。需要严格一致时，先把 `now()` 赋给字段：
   *
   *     t = now();
   *     if t >= start && t <= end { ... }
   */
  now: {
    name: "now",
    ret: { kind: "int" },
    doc: {
      summary: "当前 Unix 毫秒时间戳（时区无关）",
      params: [],
      returns: "int",
    },
    checkArgs: (ts) => (ts.length === 0 ? null : `now 不接受参数，实际 ${ts.length} 个`),
    eval: () => Date.now(),
  },

  /**
   * `parseTime(v, tz?)` —— 把日期字符串转成**毫秒时间戳**。
   *
   * 支持的输入：
   *
   *   `"2026-05-01 10:00:00"`        无时区 → 按 `tz` 解释
   *   `"2026-05-01"`                 只有日期 → 当天 00:00:00
   *   `"2026-05-01T10:00:00+08:00"`  带时区 → 按它自己的
   *   `"1714521600000"`              纯数字 → 当毫秒
   *
   * `tz` 缺省 `UTC`。解析失败返回 `0`（不抛异常）。
   */
  parseTime: {
    name: "parseTime",
    ret: { kind: "int" },
    doc: {
      summary: "日期字符串转 Unix 毫秒时间戳（解析失败返回 0）",
      params: [
        { name: "v", type: "str" },
        { name: "tz", type: "str?（默认 UTC）" },
      ],
      returns: "int",
    },
    checkArgs: (ts) => {
      if (ts.length < 1 || ts.length > 2) return `parseTime 需要 1~2 个参数，实际 ${ts.length} 个`;
      if (ts.length === 2 && ts[1]!.kind !== "str") {
        return `parseTime 的第二个参数（时区）必须是 str，实际是 ${kindName(ts[1])}`;
      }
      return null;
    },
    eval: ([v, tz]) => toMillis(v, typeof tz === "string" ? tz : "UTC") ?? 0,
  },

  /**
   * `formatTime(ts, format, tz?, locale?)` —— 按自定义模板格式化时间。
   *
   * ## 占位符
   *
   *   YYYY  四位年        YY   两位年
   *   MM    两位月        M    月（不补零）
   *   DD    两位日        D    日（不补零）
   *   HH    两位时        H    时（不补零）
   *   mm    两位分        m    分（不补零）
   *   ss    两位秒        s    秒（不补零）
   *   dddd  星期全称      dd   星期简称
   *   A     AM / PM
   *
   * 其余字符原样输出 —— 所以 `"YYYY年M月D日"` 直接可用，
   * 不需要转义。
   *
   * ## 例子
   *
   *   formatTime(ts, "YYYYMMDDHHmmss", "Asia/Shanghai")        → 20260501100000
   *   formatTime(ts, "YYYY-MM-DD dddd", "Asia/Shanghai")       → 2026-05-01 星期五
   *   formatTime(ts, "M月D日", "Asia/Shanghai")                 → 5月1日
   *   formatTime(ts, "dddd, MMMM D", "UTC", "en-US")          → Friday, May 1
   *
   * ## 参数
   *
   *   tz      IANA 名（`Asia/Shanghai`）或固定偏移（`+08:00`），缺省 `UTC`
   *   locale  `zh-CN` / `en-US`，影响 `dddd` / `dd` 的语言，缺省 `zh-CN`
   */
  formatTime: {
    name: "formatTime",
    ret: { kind: "str" },
    doc: {
      summary: "按模板格式化时间（YYYY/MM/DD/HH/mm/ss/dddd…），可指定时区与语言",
      params: [
        { name: "ts", type: "int" },
        { name: "format", type: "str" },
        { name: "tz", type: "str?（默认 UTC）" },
        { name: "locale", type: "str?（默认 zh-CN）" },
      ],
      returns: "str",
    },
    checkArgs: (ts) => {
      if (ts.length < 2 || ts.length > 4) return `formatTime 需要 2~4 个参数，实际 ${ts.length} 个`;
      for (let i = 2; i < ts.length; i++) {
        if (ts[i]!.kind !== "str") {
          return `formatTime 的第 ${i + 1} 个参数必须是 str，实际是 ${kindName(ts[i])}`;
        }
      }
      return null;
    },
    eval: ([v, fmt, tz, locale]) => {
      const zone = typeof tz === "string" ? tz : "UTC";
      const loc = typeof locale === "string" ? locale : "zh-CN";
      const ms = toMillis(v, zone);
      if (ms === null) return "";
      if (typeof fmt !== "string") return "";

      const p = timeParts(ms, zone, loc);
      const num = (k: string, pad: boolean): string => {
        const n = String(Number(p[k] ?? 0));
        return pad ? n.padStart(2, "0") : n;
      };

      /*
       * 长占位符必须先替换（`dddd` 在 `dd` 之前、`YYYY` 在 `YY` 之前），
       * 否则 `dddd` 会被 `dd` 吃掉前两个字符。
       */
      /*
       * **单次扫描**替换，不能用 `split/join` 反复替换 ——
       * `MMMM` → `May` 之后，后续的 `M` 规则会把 `May` 里的 `M` 再替换一次，
       * 输出 `5ay`（实测踩过）。所以按位置从左到右一次扫完，
       * 每个位置只匹配「最长」的那个占位符。
       */
      const tokens: readonly (readonly [string, string])[] = [
        ["dddd", p["weekday"] ?? ""],
        ["MMMM", p["monthLong"] ?? ""],
        ["MMM", p["monthShort"] ?? ""],
        ["dd", p["weekdayShort"] ?? ""],
        ["YYYY", num("year", true)],
        ["MM", num("month", true)],
        ["DD", num("day", true)],
        ["HH", num("hour", true)],
        ["mm", num("minute", true)],
        ["ss", num("second", true)],
        ["YY", num("year", true).slice(-2)],
        ["M", num("month", false)],
        ["D", num("day", false)],
        ["H", num("hour", false)],
        ["m", num("minute", false)],
        ["s", num("second", false)],
        ["A", Number(p["hour"] ?? 0) < 12 ? "AM" : "PM"],
      ];

      let out = "";
      let i = 0;
      outer: while (i < fmt.length) {
        for (const [k, v2] of tokens) {
          if (fmt.startsWith(k, i)) {
            out += v2;
            i += k.length;
            continue outer;
          }
        }
        /* 不是占位符 → 原样输出（覆盖中文、标点、空格） */
        out += fmt[i];
        i += 1;
      }
      return out;
    },
  },

  /**
   * `weekday(ts, tz?, locale?)` —— 星期几（1=周一 … 7=周日）。
   *
   * 用数字而不是字符串，方便做条件判断：
   *
   *     if weekday(t) >= 6 { ... }   # 周末
   */
  weekday: {
    name: "weekday",
    ret: { kind: "int" },
    doc: {
      summary: "星期几（ISO：1=周一…7=周日）",
      params: [
        { name: "v", type: "int | str（时间戳或日期串）" },
        { name: "tz", type: "str?（默认 UTC）" },
      ],
      returns: "int",
    },
    checkArgs: (ts) =>
      ts.length > 3
        ? `weekday 最多 3 个参数，实际 ${ts.length} 个`
        : ts.length === 0
          ? `weekday 至少需要 1 个参数`
          : null,
    eval: ([v, tz]) => {
      const zone = typeof tz === "string" ? tz : "UTC";
      const ms = toMillis(v, zone);
      if (ms === null) return 0;
      /* Intl 的 dow：0=周日；转成 ISO 的 1=周一…7=周日 */
      const dow = weekdayIndex(ms, zone);
      return dow === 0 ? 7 : dow;
    },
  },
};

/**
 * `ret` 是不是「按实参推类型」的函数形式。
 *
 * `FieldType` 是 union（全是对象），而函数也是对象 —— 直接
 * `typeof ret === "function"` 在 TS 里收窄不了，所以单独给一个守卫。
 */
export function isDynamicRet(
  ret: BuiltinFn["ret"],
): ret is (argTypes: readonly FieldType[]) => FieldType | null {
  return typeof ret === "function";
}

/** 全部内建函数名（供「模板里可用的名字」这类检查使用）。 */
export const BUILTIN_FN_NAMES: readonly string[] = Object.keys(BUILTIN_FNS);

/*
 * 加载即登记到全局名空间 —— 内建函数名是**保留名**，
 * 任何 function / helper / 变量都不许占用。
 */
for (const name of BUILTIN_FN_NAMES) {
  registerName(name, "builtin");
}

/** 是否是内建函数名。 */
export function isBuiltinFn(name: string): boolean {
  return Object.prototype.hasOwnProperty.call(BUILTIN_FNS, name);
}

/** 取内建函数声明。 */
export function getBuiltinFn(name: string): BuiltinFn | undefined {
  return BUILTIN_FNS[name];
}
