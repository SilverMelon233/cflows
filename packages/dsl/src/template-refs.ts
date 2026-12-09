/**
 * 从 `.flow` 模板正文里抽出它**读了哪些字段**。
 *
 * ## 为什么需要
 *
 * prompt 节点的 `inputs` 是从模板静态解析出来的：
 *
 *   `course.currentTime` → 模板读了 `course`
 *
 * 抽错了会导致编译期报「未知字段」，或漏掉必需的前置依赖。
 *
 * ## AST 已经是结构化的树
 *
 * 解析阶段就把 `if` / `for` / `template` 建成了节点，所以这里只需递归遍历，
 * 不用再处理文本或括号。`for` 的循环变量、`template` 的形参都要从
 * 结果里排除（它们不是 world 字段）。
 */

import { parseTemplate, type TplNode } from "./template-ast.js";
import { parseExprCode } from "./parser.js";
import { ELEM_ALIAS } from "./array-fns.js";
import type { Expr, CondExpr, Pos } from "./ast.js";

/** 抽出模板里所有字段路径引用（含局部变量名，由调用方过滤）。 */
export function templateFieldRefs(body: string): string[] {
  const out = new Set<string>();
  const parsed = parseTemplate(body);
  if (!parsed.ast) return [];
  walk(parsed.ast.nodes, out);
  return [...out];
}

/**
 * 抽出模板里**绑定的局部变量名**（`for` 变量、`template` 形参）。
 *
 * 这些名字不可能是 world 字段，不能进 prompt 节点的 inputs。
 */
export function templateLocalNames(body: string): Set<string> {
  const out = new Set<string>();
  /* 元素别名 `it` 永远算「局部名」—— 它不是 world 字段 */
  out.add(ELEM_ALIAS);
  const parsed = parseTemplate(body);
  if (!parsed.ast) return out;
  collectLocals(parsed.ast.nodes, out);
  return out;
}

/* ══════════════ 遍历 ══════════════ */

function walk(nodes: readonly TplNode[], out: Set<string>): void {
  for (const n of nodes) {
    switch (n.kind) {
      case "text":
        continue;

      case "interp":
        collectCode(n.code, out);
        continue;

      case "for":
        collectCode(n.iterable, out);
        walk(n.body, out);
        continue;

      case "if":
        for (const b of n.branches) {
          if (b.cond) collectCode(b.cond, out);
          walk(b.body, out);
        }
        continue;
    }
  }
}

function collectLocals(nodes: readonly TplNode[], out: Set<string>): void {
  for (const n of nodes) {
    switch (n.kind) {
      case "text":
      case "interp":
        continue;

      case "for":
        out.add(n.itemVar);
        if (n.indexVar) out.add(n.indexVar);
        collectLocals(n.body, out);
        continue;

      case "if":
        for (const b of n.branches) collectLocals(b.body, out);
        continue;
    }
  }
}

/* ══════════════ 表达式 → 字段引用 ══════════════ */

function collectCode(code: string, out: Set<string>): void {
  const parsed = parseExprCode(code);
  if (parsed.isErr()) return;
  collectFrom(parsed.value, out);
}

function collectFrom(e: Expr | CondExpr, out: Set<string>): void {
  switch (e.kind) {
    case "field":
      /*
       * 元素别名 `it` / `it.field`（数组函数谓词里引用当前元素）**不是 world
       * 字段**，不能进 prompt 节点的 inputs —— 否则会要求一个没人产出的 `it`。
       */
      if (e.path.split(".")[0] === ELEM_ALIAS) return;
      out.add(e.path);
      return;

    case "call":
      /* 函数名不是字段；只收参数里的 */
      for (const a of e.args) collectFrom(a.value, out);
      return;

    case "array":
      for (const x of e.items) collectFrom(x, out);
      return;

    case "object":
      for (const f of e.fields) collectFrom(f.value, out);
      return;

    case "template":
    case "string":
    case "number":
    case "bool":
    case "null":
      return;

    /*
     * 下面这些是「复合表达式」，上一轮新增时**漏在了这里** ——
     * 后果是 `${facts[0].title}` / `${a + 1}` / `${x <> y}` 里的字段
     * 引用提取不到，prompt 节点就不会订阅它们，运行期拿到 undefined。
     *
     * 每个都要递归进去，不能当成叶子跳过。
     */
    case "arith":
    case "concat":
      collectFrom(e.left, out);
      collectFrom(e.right, out);
      return;

    case "index":
      collectFrom(e.target, out);
      collectFrom(e.index, out);
      return;

    case "slice":
      collectFrom(e.target, out);
      if (e.start) collectFrom(e.start, out);
      if (e.end) collectFrom(e.end, out);
      return;

    case "attr":
      collectFrom(e.target, out);
      return;

    case "not":
      collectFrom(e.inner, out);
      return;

    case "and":
    case "or":
      for (const x of e.items) collectFrom(x, out);
      return;

    case "compare":
      collectFrom(e.left, out);
      collectFrom(e.right, out);
      return;

    case "elementOf":
      collectFrom(e.left, out);
      if (Array.isArray(e.right)) {
        for (const x of e.right as readonly Expr[]) collectFrom(x, out);
      } else {
        out.add((e.right as { readonly path: string }).path);
      }
      return;

    case "isEmpty":
      collectFrom(e.left, out);
      return;

    case "proj":
      /*
       * `.field` 是元素相对投影（数组函数参数里用），**不是 world 字段**，
       * 不收集。谓词里其它 world 字段（`.price > input.t` 的 input.t）由
       * compare 分支递归收集。显式列出，避免未来漏处理。
       */
      return;
  }
}

/* ══════════════ helper 调用（`.flow` 语法） ══════════════ */

export interface FlowHelperCall {
  /** helper 名。 */
  readonly helper: string;
  /** 调用位置（模板内相对位置，1-based）。 */
  readonly pos?: Pos;
  /** 各实参的形态：字段路径 / 字面量种类。 */
  readonly args: readonly {
    readonly index: number;
    readonly field: string | null;
    readonly literal?: "string" | "number" | "boolean" | "null" | "array" | "object";
    /** 实参是另一个 helper 调用时，记录它的名字（用于查返回类型）。 */
    readonly subHelper?: string;
  }[];
}

/**
 * 抽出模板里对 helper 的**调用**（不是变量插值）。
 *
 * ## 为什么需要
 *
 * 发布前要拦两类错误：
 *
 *   ① 调用了未注册的 helper（`${len2(x)}`）—— 运行期才炸
 *   ② 实参类型与 helper 声明不符（`${join(course)}` 而 course 不是数组）
 *
 * 两者都要在**发布前**发现，不能等线上第一次渲染。
 *
 * ## 为什么由这个文件提供（而不是 Handlebars）
 *
 * 模板语法已经是 `.flow` 的 `${...}`，Handlebars 的 parser 根本读不懂它。
 * 所以用 `.flow` 自己的表达式 parser 提取 —— 顺带拿到**结构化实参**
 * （字段路径 / 字面量），类型校验才有依据。
 */
export function templateHelperCalls(body: string): FlowHelperCall[] {
  const out: FlowHelperCall[] = [];
  const parsed = parseTemplate(body);
  if (!parsed.ast) return out;
  walkHelpers(parsed.ast.nodes, out);
  return out;
}

function walkHelpers(nodes: readonly TplNode[], out: FlowHelperCall[]): void {
  for (const n of nodes) {
    switch (n.kind) {
      case "text":
        continue;
      case "interp":
        collectCalls(n.code, out);
        continue;
      case "for":
        collectCalls(n.iterable, out);
        walkHelpers(n.body, out);
        continue;
      case "if":
        for (const b of n.branches) {
          if (b.cond) collectCalls(b.cond, out);
          walkHelpers(b.body, out);
        }
        continue;
    }
  }
}

function collectCalls(code: string, out: FlowHelperCall[]): void {
  const parsed = parseExprCode(code);
  if (parsed.isErr()) return;
  collectCallsFrom(parsed.value, out);
}

function collectCallsFrom(e: Expr | CondExpr, out: FlowHelperCall[]): void {
  switch (e.kind) {
    case "call": {
      out.push({
        helper: e.fn,
        pos: e.pos,
        args: e.args.map((a, index) => {
          const desc = describeArg(a.value);
          return { index, ...desc };
        }),
      });
      /* 参数里还可能有嵌套调用 */
      for (const a of e.args) collectCallsFrom(a.value, out);
      return;
    }
    case "arith":
    case "concat":
      collectCallsFrom(e.left, out);
      collectCallsFrom(e.right, out);
      return;
    case "index":
      collectCallsFrom(e.target, out);
      collectCallsFrom(e.index, out);
      return;
    case "slice":
      collectCallsFrom(e.target, out);
      if (e.start) collectCallsFrom(e.start, out);
      if (e.end) collectCallsFrom(e.end, out);
      return;
    case "attr":
      collectCallsFrom(e.target, out);
      return;
    case "array":
      for (const x of e.items) collectCallsFrom(x, out);
      return;
    case "object":
      for (const f of e.fields) collectCallsFrom(f.value, out);
      return;
    case "not":
      collectCallsFrom(e.inner, out);
      return;
    case "and":
    case "or":
      for (const x of e.items) collectCallsFrom(x, out);
      return;
    case "compare":
      collectCallsFrom(e.left, out);
      collectCallsFrom(e.right, out);
      return;
    case "elementOf": {
      collectCallsFrom(e.left, out);
      const r = e.right;
      if (Array.isArray(r)) for (const x of r as readonly Expr[]) collectCallsFrom(x, out);
      return;
    }
    case "isEmpty":
      collectCallsFrom(e.left, out);
      return;
    default:
      return;
  }
}

/** 把一个实参压成「字段路径 / 字面量种类」——类型校验只需要这个粒度。 */
function describeArg(
  e: Expr,
): { field: string | null; literal?: FlowHelperCall["args"][number]["literal"]; subHelper?: string } {
  switch (e.kind) {
    case "field":
      return { field: e.path };
    case "string":
      return { field: null, literal: "string" };
    case "number":
      return { field: null, literal: "number" };
    case "bool":
      return { field: null, literal: "boolean" };
    case "null":
      return { field: null, literal: "null" };
    case "array":
      return { field: null, literal: "array" };
    case "object":
      return { field: null, literal: "object" };
    case "call":
      /* 子表达式：`${join(len(x))}` —— 用内层 helper 的返回类型校验 */
      return { field: null, subHelper: e.fn };
    default:
      /* 复合表达式（算术 / 索引）—— 不提供静态类型，跳过校验 */
      return { field: null };
  }
}
