/**
 * **编译器错误的 i18n 目录**（zh / en）。
 *
 * ## 设计：code + params，可回退
 *
 * 每条错误可以带一个 `code` 和 `params`（如 `{ field: "input.x" }`）。
 * 渲染时按 locale 查目录拼出本地化文案；**没有 code 的错误回退到原始
 * `message`**（现在多为中文），保证渐进式迁移不出乱码。
 *
 * 这样：
 *   - 前端按用户语言调 `translateError(err, "en")` 得到英文
 *   - 宿主也可以自己拿 code 做二次加工
 *   - 未覆盖的错误仍然可读（中文原文），不会变成空
 */

import type { CheckError } from "./checker.js";
import type { ParseError } from "./parser.js";
import type { LowerError } from "./lower.js";
import type { TemplateCheckIssue } from "./template-check.js";

export type ErrorLocale = "zh" | "en";

/** 可本地化的错误码。 */
export type ErrorCode =
  | "unknown-field"
  | "type-conflict"
  | "field-type-conflict"
  | "literal-type-mismatch"
  | "unknown-function"
  | "arg-type-mismatch"
  | "missing-arg"
  | "return-count-mismatch"
  | "name-taken"
  | "no-single-target"
  | "projection-forbidden"
  | "cond-not-bool"
  | "promptfn-dup"
  | "promptfn-bind-unknown"
  | "promptfn-return-mismatch"
  | "promptfn-template-str"
  | "multiple-workers"
  | "type-unresolved"
  | "llm-arg-not-field"
  | "llm-returns-not-object";

type Catalog = Record<ErrorCode, { zh: string; en: string }>;

/** 每个 code 的中英文模板；`{x}` 用 params 填。 */
const CATALOG: Catalog = {
  "unknown-field": {
    zh: "未知字段：{field}",
    en: "Unknown field: {field}",
  },
  "type-conflict": {
    zh: "类型不符：{what}",
    en: "Type mismatch: {what}",
  },
  "field-type-conflict": {
    zh: "字段类型冲突：{field}（已有 {prev}，此处 {next}）",
    en: "Field type conflict: {field} (existing {prev}, here {next})",
  },
  "literal-type-mismatch": {
    zh: "字面量类型不符：{field}",
    en: "Literal type mismatch: {field}",
  },
  "unknown-function": {
    zh: "未注册的函数：{fn}",
    en: "Unregistered function: {fn}",
  },
  "arg-type-mismatch": {
    zh: "{fn} 的第 {index} 个参数类型不符（要 {want}，实际 {got}）",
    en: "{fn} argument #{index} type mismatch (want {want}, got {got})",
  },
  "missing-arg": {
    zh: "{fn} 缺少必填参数 {name}",
    en: "{fn} is missing required argument {name}",
  },
  "return-count-mismatch": {
    zh: "输出个数不符：{fn} 有 {n} 个输出，这里接了 {m} 个",
    en: "Output count mismatch: {fn} has {n} outputs, {m} targets here",
  },
  "name-taken": {
    zh: "名字「{name}」已被占用，不能用作字段/变量",
    en: "Name \"{name}\" is already taken; cannot be used as a field/variable",
  },
  "no-single-target": {
    zh: "赋值左侧只能是单个目标",
    en: "Assignment left-hand side must be a single target",
  },
  "projection-forbidden": {
    zh: "函数调用后面不能直接取字段：{fn}(...).{field}",
    en: "Cannot project a field directly after a call: {fn}(...).{field}",
  },
  "cond-not-bool": {
    zh: "if 的条件必须是 bool，实际是 {kind}",
    en: "if condition must be bool, got {kind}",
  },
  "promptfn-dup": {
    zh: "promptfn {name} 重复定义",
    en: "promptfn {name} is defined more than once",
  },
  "promptfn-bind-unknown": {
    zh: "promptfn 的类型绑定指向未知字段：{bind}",
    en: "promptfn type binding points to unknown field: {bind}",
  },
  "promptfn-return-mismatch": {
    zh: "promptfn {name} 的表达式体类型 {got} 与返回类型 {want} 不符",
    en: "promptfn {name} body type {got} does not match return type {want}",
  },
  "promptfn-template-str": {
    zh: "promptfn {name} 的模板体返回 str，但声明了 {want} 的返回绑定",
    en: "promptfn {name} template body returns str, but a {want} return binding was declared",
  },
  "multiple-workers": {
    zh: "一条语句只能有一个外部操作，这里出现了 {n} 个：{names}",
    en: "Only one external operation allowed per statement; found {n}: {names}",
  },
  "type-unresolved": {
    zh: "字段 {field} 的类型无法确定：{where}未定",
    en: "Type of field {field} is undetermined: {where}",
  },
  "llm-arg-not-field": {
    zh: "{fn} 的参数 {name} 必须是字段引用，不能是 {kind}",
    en: "{fn} argument {name} must be a field reference, not {kind}",
  },
  "llm-returns-not-object": {
    zh: "llm.object 的 returns 必须是 object 类型",
    en: "llm.object returns must be an object type",
  },
};

/** 任意带可选 code/params 的错误（各阶段的错误共享形状）。 */
export interface LocalizableError {
  readonly line: number;
  readonly column: number;
  readonly message: string;
  readonly hint?: string;
  readonly code?: ErrorCode;
  readonly params?: Readonly<Record<string, string | number>>;
}

function fill(tpl: string, params: Readonly<Record<string, string | number>>): string {
  return tpl.replace(/\{(\w+)\}/g, (_, k: string) => String(params[k] ?? `{${k}}`));
}

/**
 * 把一个错误本地化为指定语言的字符串（含行号:列号）。
 *
 * 有 `code` → 查目录拼文案；没有 → 回退 `message`（多为中文原文）。
 * `hint` 原样附在后面（hint 目前多为中文，未来也可 code 化）。
 */
export function translateError(e: LocalizableError, locale: ErrorLocale = "zh"): string {
  const head = e.code && CATALOG[e.code] ? fill(CATALOG[e.code][locale], e.params ?? {}) : e.message;
  const pos = `${e.line}:${e.column}`;
  return e.hint ? `${pos} ${head}\n    → ${e.hint}` : `${pos} ${head}`;
}

/** 批量本地化。 */
export function translateErrors(
  errors: readonly LocalizableError[],
  locale: ErrorLocale = "zh",
): string[] {
  return errors.map((e) => translateError(e, locale));
}

export type { CheckError, ParseError, LowerError, TemplateCheckIssue };
