/**
 * **函数目录** —— 给编辑器「函数参考」面板用的统一 DTO。
 *
 * 编辑器要展示**四类**可调用的东西，各带输入/输出类型：
 *
 *   1. **语言内建函数**（`len` / `join` / `slice` / `sort`…）—— flow 与模板都能用
 *   2. **数组高阶函数**（`map` / `filter` / `sortBy` / `findIndex`…）—— flow 与模板都能用
 *   3. **注册函数**（宿主 `defineFunction`，如 `kb.search`）—— 只能在 `.flow` 语句里调
 *   4. **模板 helper**（宿主 `defineHelper`）—— 只能在模板 `${...}` 里调
 *
 * 再加一类**包内 promptfn**（`<flow>.promptfn` 里定义的），它是**每个包各自的**，
 * 由 `extractPromptFns` 从包文件解析。
 *
 * ## 为什么住 dsl
 *
 * 它要同时看到 schema（内建 + zod→类型）、engine（注册函数）、helpers（helper），
 * 以及 array-fns。dsl 正好依赖这三者。编辑器内核（editor 包）只依赖 schema，
 * 让它自己聚合会引入不必要的依赖。
 *
 * ## 用途边界
 *
 * 这是**只读速查**：产出纯数据（无副作用、不注册任何东西），宿主原样转给前端。
 */

import { BUILTIN_FNS, type BuiltinFnDoc } from "@silvermelon233/cflows-schema";
import { describeZodType, describeType } from "@silvermelon233/cflows-schema";
import { listFunctions } from "@silvermelon233/cflows-engine";
import { helperTypesAll } from "@silvermelon233/cflows-helpers";
import { ARRAY_FNS } from "./array-fns.js";
import { parsePromptFns } from "./parser.js";
import type { PromptFnStmt, PromptFnParam } from "./ast.js";
import type { FieldType } from "@silvermelon233/cflows-schema";
import type { z } from "zod";

/** 一个可调用项出现在哪里（决定用户能在哪种位置写它）。 */
export type CatalogScope = "flow" | "prompt" | "both";

/** 参数/返回值的一条。`type` 是可读类型串。 */
export interface CatalogField {
  readonly name: string;
  readonly type: string;
  /** 是否可选。 */
  readonly optional?: boolean;
  readonly description?: string | null;
}

/** 目录里的一项。 */
export interface CatalogEntry {
  /** 调用名（如 `map` / `kb.search` / `courseTotal`）。 */
  readonly name: string;
  /** 分类：内建 / 数组 / 注册函数 / helper / promptfn。 */
  readonly group: "builtin" | "array" | "function" | "helper" | "promptfn";
  /** 一句话说明。 */
  readonly summary: string;
  /** 可用位置。 */
  readonly scope: CatalogScope;
  readonly params: readonly CatalogField[];
  readonly returns: string;
  /** 额外签名/绑定信息（promptfn 的返回绑定之类）。 */
  readonly signature?: string;
}

/* ══════════════ ① 语言内建函数 ══════════════ */

function builtinEntries(): CatalogEntry[] {
  return Object.values(BUILTIN_FNS).map((fn) => {
    const d: BuiltinFnDoc | undefined = fn.doc;
    return {
      name: fn.name,
      group: "builtin",
      summary: d?.summary ?? "",
      scope: "both",
      params: (d?.params ?? []).map((p) => ({ name: p.name, type: p.type })),
      returns: d?.returns ?? (typeof fn.ret === "function" ? "（依实参）" : describeType(fn.ret)),
    };
  });
}

/* ══════════════ ② 数组高阶函数 ══════════════ */

function arrayEntries(): CatalogEntry[] {
  return ARRAY_FNS.map((fn) => ({
    name: fn.name,
    group: "array",
    summary: fn.doc.summary,
    scope: "both",
    params: fn.doc.params.map((p) => ({ name: p.name, type: p.type })),
    returns: fn.doc.returns,
  }));
}

/* ══════════════ ③ 注册函数（宿主 defineFunction） ══════════════ */

function typeLabel(t: FieldType | null, loose: boolean, fallback: string): string {
  if (t) return describeType(t);
  return loose ? "任意值" : fallback;
}

function zodField(schema: z.ZodType): { type: string; optional: boolean; description?: string | null } {
  const doc = describeZodType(schema);
  const def = (schema as unknown as { _zod?: { def?: { type?: string } } })._zod?.def?.type;
  const optional = def === "optional" || def === "nullish" || def === "default";
  const desc = (schema as unknown as { description?: string }).description ?? null;
  return {
    type: typeLabel(doc.type, doc.loose, doc.label),
    optional,
    ...(desc !== null ? { description: desc } : {}),
  };
}

function functionEntries(): CatalogEntry[] {
  return listFunctions().map((f) => {
    const inputs = Object.entries(f.inputs).map(([name, schema]) => ({
      name,
      ...zodField(schema as z.ZodType),
    }));
    const outputs = Object.entries(f.outputs).map(([name, schema]) => ({
      name,
      type: zodField(schema as z.ZodType).type,
    }));
    /* 注册函数 outputs 可能是 {cases: ...} 这种多键——拼成一句 */
    const returns =
      outputs.length === 1
        ? outputs[0]!.type
        : `{${outputs.map((o) => `${o.name}: ${o.type}`).join(", ")}}`;
    return {
      name: f.name,
      group: "function" as const,
      summary: f.description || f.label,
      scope: "flow" as const,
      params: inputs,
      returns,
    };
  });
}

/* ══════════════ ④ 模板 helper ══════════════ */

function helperEntries(): CatalogEntry[] {
  const out: CatalogEntry[] = [];
  for (const [name, types] of helperTypesAll()) {
    const params = types.args.map((schema, i) => ({
      name: `arg${i + 1}`,
      ...zodField(schema as z.ZodType),
    }));
    if (types.rest) {
      params.push({ name: "...rest", ...zodField(types.rest as z.ZodType) });
    }
    const retDoc = describeZodType(types.returns as z.ZodType);
    out.push({
      name,
      group: "helper",
      summary: `模板 helper（${params.length} 参）`,
      scope: "prompt",
      params,
      returns: typeLabel(retDoc.type, retDoc.loose, retDoc.label),
    });
  }
  return out;
}

/* ══════════════ ⑤ 包内 promptfn ══════════════ */

/** promptfn 参数/返回的可读类型（绑定到字段 → 用字段类型）。 */
export interface PromptFnCatalogInfo {
  readonly name: string;
  readonly params: readonly { readonly name: string; readonly type: string }[];
  readonly returns: string;
  /** 返回类型绑定的字段（如 `input.facts[0]`）；null = 默认 str。 */
  readonly returnBind: string | null;
}

/**
 * 从 `<flow>.promptfn` 源解析 promptfn 列表。
 *
 * 返回**只读信息**（名字 / 参数绑定 / 返回绑定）。类型解析靠调用方给的
 * `resolve`（字段路径 → 可读类型串）—— 因为 promptfn 的参数/返回类型
 * **绑定到已有字段**，要结合场景契约才能显示成 `array<str>` 这种。
 *
 * @param src      `.promptfn` 文件内容
 * @param resolve  字段路径 → 可读类型（如 `input.facts` → `array<{...}>`）
 */
export function extractPromptFns(
  src: string,
  resolve?: (path: string) => string | null,
): PromptFnCatalogInfo[] {
  const parsed = parsePromptFns(src);
  if (parsed.isErr()) return [];
  return parsed.value.map((stmt: PromptFnStmt) => {
    const params = stmt.params.map((p: PromptFnParam) => ({
      name: p.name,
      type: describeBind(p.bind, resolve),
    }));
    const returns = stmt.returnBind === null ? "str" : describeBind(stmt.returnBind, resolve);
    return {
      name: stmt.name,
      params,
      returns,
      returnBind: stmt.returnBind,
    };
  });
}

/** 字段绑定 → 可读类型串（拿不到就显示绑定路径本身）。 */
function describeBind(path: string, resolve?: (p: string) => string | null): string {
  if (resolve) {
    const t = resolve(path);
    if (t) return `${t}（绑定 ${path}）`;
  }
  return `（绑定 ${path}）`;
}

/* ══════════════ 汇总 ══════════════ */

/**
 * 构建**全部**内置/注册函数的目录（不含 promptfn —— 那是每个包各自的，
 * 由 `extractPromptFns` 单独取）。
 */
export function buildCatalog(): CatalogEntry[] {
  return [...builtinEntries(), ...arrayEntries(), ...functionEntries(), ...helperEntries()];
}
