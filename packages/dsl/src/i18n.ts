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
  | "llm-returns-not-object"
  | "llm-object-needs-target"
  | "llm-object-missing-returns"
  | "type-not-converged"
  | "target-no-type"
  | "proj-outside-array-fn"
  | "unknown-function-or-helper"
  | "unknown-arg"
  | "array-fn-arity"
  | "promptfn-arg-count"
  | "promptfn-arg-type"
  | "promptfn-bind-not-array"
  | "promptfn-ref-unavailable"
  | "promptfn-cycle"
  | "fail-unknown-field"
  | "array-elem-mismatch"
  | "object-duplicate-key"
  | "nullable-bool-cond"
  | "cond-ordering-type"
  | "cond-ordering-type-value"
  | "cond-eq-nonscalar"
  | "cond-compare-mismatch"
  | "cond-null-guard"
  | "elementof-right-invalid"
  | "elementof-not-array"
  | "elementof-nonscalar"
  | "elementof-type-mismatch"
  | "isempty-wrong-type"
  | "template-parse-failed"
  | "template-expr-unparsable"
  | "template-for-unparsable"
  | "template-for-not-array"
  | "template-cond-unparsable"
  | "template-nonscalar"
  | "helper-arg-count"
  | "helper-arg-type"
  | "macro-recursive"
  | "macro-body-parse-failed"
  | "macro-expr-unparsable"
  | "index-target-unparsable"
  | "index-not-array"
  | "index-not-number"
  | "slice-target-unparsable"
  | "slice-not-array"
  | "slice-not-number"
  | "concat-unparsable"
  | "concat-not-str"
  | "concat-not-array"
  | "concat-elem-mismatch"
  | "arith-not-number"
  | "array-fn-arg-not-array"
  | "array-fn-unknown-field"
  | "array-fn-no-proj"
  | "helper-unknown"
  | "template-promptfn-arity"
  | "template-promptfn-arg-type"
  | "cond-operand-complex"
  | "cond-elementof-tuple-nonliteral"
  | "cond-call-not-encodable"
  | "builtin-arg-invalid";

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
  "llm-object-needs-target": {
    zh: "llm.object 必须赋给一个字段（作为命名空间）",
    en: "llm.object must be assigned to a field (as a namespace)",
  },
  "llm-object-missing-returns": {
    zh: "llm.object 缺少 returns= 参数",
    en: "llm.object is missing the returns= argument",
  },
  "type-not-converged": {
    zh: "类型推导未收敛（迭代 {rounds} 轮仍有变化）",
    en: "Type inference did not converge ({rounds} rounds with changes)",
  },
  "target-no-type": {
    zh: "目标字段没有类型：{field}",
    en: "Target field has no type: {field}",
  },
  "proj-outside-array-fn": {
    zh: "投影 .{field} 只能用在数组函数的参数里",
    en: "Projection .{field} can only be used inside array-function arguments",
  },
  "unknown-function-or-helper": {
    zh: "未知函数或 helper：{fn}",
    en: "Unknown function or helper: {fn}",
  },
  "unknown-arg": {
    zh: "函数 {fn} 没有参数 {name}",
    en: "Function {fn} has no argument {name}",
  },
  "array-fn-arity": {
    zh: "{fn} 需要 2 个参数（数组, 谓词/投影），传了 {got} 个",
    en: "{fn} expects 2 arguments (array, predicate/projection), got {got}",
  },
  "promptfn-arg-count": {
    zh: "promptfn {fn} 需要 {want} 个参数，传了 {got} 个",
    en: "promptfn {fn} expects {want} arguments, got {got}",
  },
  "promptfn-arg-type": {
    zh: "promptfn {fn} 的第 {index} 个参数（{name}）类型不符（要 {want}，实际 {got}）",
    en: "promptfn {fn} argument #{index} ({name}) type mismatch (want {want}, got {got})",
  },
  "promptfn-bind-not-array": {
    zh: "promptfn 的 [0] 只能用于数组字段：{bind}",
    en: "promptfn [0] can only be used on an array field: {bind}",
  },
  "promptfn-ref-unavailable": {
    zh: "promptfn {name} 引用了不可用的函数：{dep}（该函数编译失败或不存在）",
    en: "promptfn {name} references an unavailable function: {dep} (failed to compile or does not exist)",
  },
  "promptfn-cycle": {
    zh: "promptfn {name} 处于循环依赖中（禁止递归）",
    en: "promptfn {name} is in a dependency cycle (recursion is not allowed)",
  },
  "fail-unknown-field": {
    zh: "fail 消息引用了未知字段：{field}",
    en: "fail message references an unknown field: {field}",
  },
  "array-elem-mismatch": {
    zh: "数组元素类型不一致：{got} 与 {want} 混用",
    en: "Inconsistent array element types: {got} mixed with {want}",
  },
  "object-duplicate-key": {
    zh: "对象字面量里有重复的键：{key}",
    en: "Duplicate key in object literal: {key}",
  },
  "nullable-bool-cond": {
    zh: "可空布尔字段不能直接当条件：{field}",
    en: "Nullable bool field cannot be used directly as a condition: {field}",
  },
  "cond-ordering-type": {
    zh: "有序比较只能用于数值：{side}侧是 {kind}",
    en: "Ordering comparison only works on numbers: {side} side is {kind}",
  },
  "cond-ordering-type-value": {
    zh: "有序比较只能用于数值或字符串：{side}侧是 {kind}",
    en: "Ordering comparison only works on numbers or strings: {side} side is {kind}",
  },
  "cond-eq-nonscalar": {
    zh: "相等比较只支持标量：{side}侧是 {kind}",
    en: "Equality comparison only supports scalars: {side} side is {kind}",
  },
  "cond-compare-mismatch": {
    zh: "比较两侧类型不一致（左 {left}，右 {right}）",
    en: "Incompatible comparison operands (left {left}, right {right})",
  },
  "cond-null-guard": {
    zh: "可空字段参与比较但未排除 null：{field}",
    en: "Nullable field used in a comparison without null-guarding: {field}",
  },
  "elementof-right-invalid": {
    zh: "elementOf 的右侧必须是字段或字面量元组",
    en: "Right-hand side of elementOf must be a field or a literal tuple",
  },
  "elementof-not-array": {
    zh: "elementOf 的右侧必须是数组：{field} 是 {kind}",
    en: "Right-hand side of elementOf must be an array: {field} is {kind}",
  },
  "elementof-nonscalar": {
    zh: "elementOf 只支持标量元素：{field} 的元素是 {kind}",
    en: "elementOf only supports scalar elements: {field} elements are {kind}",
  },
  "elementof-type-mismatch": {
    zh: "elementOf 两侧类型不一致",
    en: "elementOf operands have incompatible types",
  },
  "isempty-wrong-type": {
    zh: "isEmpty 只接受 array / str：{kind}",
    en: "isEmpty only accepts array / str: {kind}",
  },
  "template-parse-failed": {
    zh: "模板解析失败",
    en: "Template parse failed",
  },
  "template-expr-unparsable": {
    zh: "插值里的表达式无法解析：{code}",
    en: "Cannot parse expression in interpolation: {code}",
  },
  "template-for-unparsable": {
    zh: "for 的容器无法解析：{code}",
    en: "Cannot parse the for-loop container: {code}",
  },
  "template-for-not-array": {
    zh: "for 只能遍历数组或 map，实际是 {kind}",
    en: "for can only iterate arrays or maps, got {kind}",
  },
  "template-cond-unparsable": {
    zh: "if 的条件无法解析：{code}",
    en: "Cannot parse the if condition: {code}",
  },
  "template-nonscalar": {
    zh: "插值不能是 {kind}（会渲染成 [object Object]）",
    en: "Interpolation cannot be {kind} (would render as [object Object])",
  },
  "helper-arg-count": {
    zh: "{fn} 只声明了 {want} 个参数，模板传了 {got} 个",
    en: "{fn} declares only {want} arguments, template passed {got}",
  },
  "helper-arg-type": {
    zh: "{fn} 的第 {index} 个参数类型不符（要 {want}，实际 {got}）",
    en: "{fn} argument #{index} type mismatch (want {want}, got {got})",
  },
  "macro-recursive": {
    zh: "宏 {name} 递归调用自己",
    en: "Macro {name} calls itself recursively",
  },
  "macro-body-parse-failed": {
    zh: "宏 {name} 的函数体解析失败",
    en: "Failed to parse macro {name} body",
  },
  "macro-expr-unparsable": {
    zh: "promptfn {name} 的表达式体无法解析",
    en: "Cannot parse promptfn {name} expression body",
  },
  "index-target-unparsable": {
    zh: "索引的目标无法解析",
    en: "Cannot resolve the indexing target",
  },
  "index-not-array": {
    zh: "只有数组能用 `[]` 索引（实际是 {kind}）",
    en: "Only arrays can be indexed with `[]` (got {kind})",
  },
  "index-not-number": {
    zh: "数组下标必须是数值（实际是 {kind}）",
    en: "Array index must be a number (got {kind})",
  },
  "slice-target-unparsable": {
    zh: "切片的目标无法解析",
    en: "Cannot resolve the slice target",
  },
  "slice-not-array": {
    zh: "只有数组能切片（实际是 {kind}）",
    en: "Only arrays can be sliced (got {kind})",
  },
  "slice-not-number": {
    zh: "切片下标必须是数值（实际是 {kind}）",
    en: "Slice bound must be a number (got {kind})",
  },
  "concat-unparsable": {
    zh: "拼接的操作数类型无法解析",
    en: "Cannot resolve concatenation operand types",
  },
  "concat-not-str": {
    zh: "`<>` 只能拼接字符串（实际 {got}）",
    en: "`<>` only concatenates strings (got {got})",
  },
  "concat-not-array": {
    zh: "`++` 只能拼接数组（实际 {got}）",
    en: "`++` only concatenates arrays (got {got})",
  },
  "concat-elem-mismatch": {
    zh: "`++` 两侧的数组元素类型必须一致（左 {left}，右 {right}）",
    en: "`++` operands must have matching element types (left {left}, right {right})",
  },
  "arith-not-number": {
    zh: "算术运算的{side}必须是数值（实际 {kind}）",
    en: "Arithmetic operand ({side}) must be a number (got {kind})",
  },
  "array-fn-arg-not-array": {
    zh: "{fn} 的第一个参数必须是数组",
    en: "{fn} first argument must be an array",
  },
  "array-fn-unknown-field": {
    zh: "{fn} 里引用了元素不存在的字段：.{field}",
    en: "{fn} references a field that does not exist on the element: .{field}",
  },
  "array-fn-no-proj": {
    zh: "{fn} 的元素是 {kind}，没有字段可投影",
    en: "{fn} elements are {kind}; there are no fields to project",
  },
  "helper-unknown": {
    zh: "未知函数或 helper：{fn}",
    en: "Unknown function or helper: {fn}",
  },
  "template-promptfn-arity": {
    zh: "promptfn {fn} 需要 {want} 个参数，模板传了 {got} 个",
    en: "promptfn {fn} expects {want} arguments, template passed {got}",
  },
  "template-promptfn-arg-type": {
    zh: "promptfn {fn} 的第 {index} 个参数类型不符",
    en: "promptfn {fn} argument #{index} type mismatch",
  },
  "cond-operand-complex": {
    zh: "条件里不能直接用这种表达式（{what}）",
    en: "This expression cannot be used directly in a condition ({what})",
  },
  "cond-elementof-tuple-nonliteral": {
    zh: "elementOf 的字面量元组里只能是字面量",
    en: "elementOf literal tuples may only contain literals",
  },
  "cond-call-not-encodable": {
    zh: "这个表达式不能直接作为 if 的条件",
    en: "This expression cannot be used directly as an if condition",
  },
  "builtin-arg-invalid": {
    zh: "函数 {fn} 的参数不合法：{detail}",
    en: "Invalid argument for builtin {fn}: {detail}",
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
