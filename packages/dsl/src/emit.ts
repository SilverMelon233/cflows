/**
 * **AST → `.flow` 源码** 的生成器（printer）。
 *
 * ## 为什么以 AST 为准，而不是 `StoredFlow`
 *
 * `StoredFlow` 是**运行时形态**：`if` 被拆成每个节点上的 `when`，`else`
 * 变成「前 N 个条件的否定」（`{not:{any:[...]}}`）。从它反推源码要么
 * 靠模式匹配去猜「哪些节点属于同一个 if 链」（猜错就生成语义不等价的
 * 源码），要么只能退化成「每个 when 一个独立 if 块」（语义对，但和图
 * 上的分支对不上）。
 *
 * `AST`（`FlowFile`）本来就是**源码的结构**：`IfStmt` 直接带 `branches`
 * （`cond` 为 undefined 就是 `else`）。所以：
 *
 * ```text
 * AST ⇄ 源码        一一对应，结构化且有 pos
 * AST  → StoredFlow  编译（lower），供引擎与 z3 使用
 * ```
 *
 * 前端编辑 `AST`，存储三层：`ast` / `source` / `definition`。
 *
 * ## 注释
 *
 * 不还原原始注释（信息已不在 AST 里），而是**按语句生成**一条：
 * 说明这是哪个节点、什么类型。机器产出的源码以「读得懂」为目标。
 *
 * ## 往返保证
 *
 * `emit(parse(src))` 应当能再次 `parse` 并通过 `check`，且编译出的
 * `StoredFlow` 与原 AST 一致 —— 这是 `emit.test.ts` 里钉住的核心不变量。
 */

import { err, ok, type Result } from "neverthrow";
import type { Cond, FieldType, InvariantError } from "@silvermelon233/cflows-schema";
import type {
  AssignStmt,
  CondExpr,
  Expr,
  FailStmt,
  FlowFile,
  IfStmt,
  Pos,
  Stmt,
  PromptFnStmt,
} from "./ast.js";

/* ══════════════ 配置 ══════════════ */

export interface EmitOptions {
  /**
   * 是否输出生成的注释。
   *
   * 默认 **false** —— 生成的源码**不含任何注释**。
   *
   * 理由：注释是人的表达，机器生成的注释（`# output.text ← 表达式`）
   * 只是噪音 —— 每行都有一句，读起来反而更乱，而且会随生成器改动而变化，
   * 让 diff 变脏。
   *
   * 需要时（调试、文档）显式传 `comments: true`。
   */
  readonly comments?: boolean;
  /** 缩进（默认两空格）。 */
  readonly indent?: string;
}

/* ══════════════ 字面量 ══════════════ */

/**
 * 字符串字面量。
 *
 * `.flow` 的字符串**只能双引号**（单引号是词法错误 —— 实测踩过）。
 * 用 `JSON.stringify` 正好给出带转义的双引号形式。
 */
function str(s: string): string {
  return JSON.stringify(s);
}

/**
 * 数字 → 源码。
 *
 * `Infinity` / `NaN` 写不进 `.flow`（语言没有这两个字面量）。正常流程下
 * 不可能出现（`parseFlow` 造不出来），只有程序化构造 AST 才会 —— 但这里
 * 仍然走错误收集，因为**运行期不允许 throw**。
 */
function num(n: number, ctx: EmitCtx): string {
  if (!Number.isFinite(n)) {
    ctx.errors.push(`无法生成非有限数字：${n} —— .flow 没有 Infinity / NaN 字面量`);
    return "0";
  }
  return String(n);
}

/* ══════════════ 表达式：优先级 ══════════════ */

/**
 * 各层优先级（数字越大越「紧」）。
 *
 * 与 parser 的规则一致：
 *
 *   or  <  and  <  比较  <  concat(<> ++)  <  加减  <  乘除  <  幂  <  一元/原子
 */
const PREC = {
  or: 1,
  and: 2,
  cmp: 3,
  concat: 4,
  add: 5,
  mul: 6,
  pow: 7,
  atom: 8,
} as const;

/** 二元算术算子的优先级。 */
function arithPrec(op: string): number {
  switch (op) {
    case "**":
      return PREC.pow;
    case "*":
    case "/":
    case "//":
    case "%":
      return PREC.mul;
    case "+":
    case "-":
      return PREC.add;
    default:
      return PREC.add;
  }
}

/** 给子表达式加括号（当它的优先级不足以「自负盈亏」时）。 */
function paren(s: string, childPrec: number, needPrec: number): string {
  return childPrec < needPrec ? `(${s})` : s;
}

/* ══════════════ 表达式 → 源码 ══════════════ */

/**
 * 生成一个表达式。
 *
 * 返回 `{ text, prec }` —— 调用方据此决定要不要加括号。
 */
function expr(e: Expr | CondExpr, parentPrec = 0, ctx: EmitCtx): string {
  const { text, prec } = exprPrec(e, ctx);
  return paren(text, prec, parentPrec);
}

function exprPrec(e: Expr | CondExpr, ctx: EmitCtx): { text: string; prec: number } {
  switch (e.kind) {
    case "string":
      return { text: str(e.value), prec: PREC.atom };
    case "number":
      return { text: num(e.value, ctx), prec: PREC.atom };
    case "bool":
      return { text: String(e.value), prec: PREC.atom };
    case "null":
      return { text: "null", prec: PREC.atom };

    case "array":
      return {
        text: `[${e.items.map((x) => expr(x, 0, ctx)).join(", ")}]`,
        prec: PREC.atom,
      };

    case "object": {
      /*
       * 有两种「object」，判别靠 `fields` 的形状：
       *
       *   表达式字面量   fields 是 **数组**  [{key, value}]
       *   类型表达式     fields 是 **Record** {k: FieldType}
       *
       * 后者出现在 `llm.object(returns={...})` 里 —— parser 把类型语法
       * 原样塞进了 `Expr` 的位置（`as unknown` 绕过类型检查）。
       */
      if (Array.isArray(e.fields)) {
        return {
          text: `{${(e.fields as readonly { key: string; value: Expr }[])
            .map((f) => `${f.key}: ${expr(f.value, 0, ctx)}`)
            .join(", ")}}`,
          prec: PREC.atom,
        };
      }
      /* 类型表达式形态 */
      return {
        text: `{${Object.entries(e.fields as unknown as Record<string, FieldType>)
          .map(([k, v]) => `${k}: ${typeToSrc(v)}`)
          .join(", ")}}`,
        prec: PREC.atom,
      };
    }

    case "field":
      return { text: `${e.path}${e.nonNull ? "!" : ""}`, prec: PREC.atom };

    case "call": {
      /*
       * 位置参数在 AST 里的 `name` 是下标字符串（`"0"`、`"1"`），
       * 关键字参数是名字。生成时按同一规则还原：
       *
       *   name 是纯数字 → 位置参数，只写值
       *   否则           → `name=value`
       */
      const args = e.args.map((a) => {
        /* `returns=` 的值是**类型语法**，不是值表达式 */
        if (a.name === "returns") return `returns=${typeExprSrc(a.value)}`;
        return /^\d+$/.test(a.name) ? expr(a.value, 0, ctx) : `${a.name}=${expr(a.value, 0, ctx)}`;
      });
      const call = `${e.fn}(${args.join(", ")})`;
      const proj = e.project !== undefined ? `.${e.project}` : "";
      const bang = e.nonNull ? "!" : "";
      return { text: `${call}${proj}${bang}`, prec: PREC.atom };
    }

    case "template": {
      /*
       * `prompt \`...\`` —— 模板正文原样放进反引号。
       *
       * 正文里若有反引号，改用三引号。两样都有就表达不了（极其罕见）。
       */
      const fmt =
        e.format.length > 0
          ? `.format(${e.format.map((f) => `${f.name} = ${expr(f.value, 0, ctx)}`).join(", ")})`
          : "";
      const body = templateBody(e.body, ctx);
      return { text: `prompt ${body}${fmt}`, prec: PREC.atom };
    }

    case "arith": {
      const p = arithPrec(e.op);
      /* `**` 右结合：右侧同优先级不再加括号 */
      const rightPrec = e.op === "**" ? p : p + 1;
      return {
        text: `${expr(e.left, p, ctx)} ${e.op} ${expr(e.right, rightPrec, ctx)}`,
        prec: p,
      };
    }

    case "concat": {
      const p = PREC.concat;
      return {
        text: `${expr(e.left, p, ctx)} ${e.op} ${expr(e.right, p + 1, ctx)}`,
        prec: p,
      };
    }

    case "index":
      return {
        text: `${expr(e.target, PREC.atom, ctx)}[${expr(e.index, 0, ctx)}]`,
        prec: PREC.atom,
      };

    case "slice": {
      const start = e.start ? expr(e.start, 0, ctx) : "";
      const end = e.end ? expr(e.end, 0, ctx) : "";
      return {
        text: `${expr(e.target, PREC.atom, ctx)}[${start}:${end}]`,
        prec: PREC.atom,
      };
    }

    case "attr":
      return {
        text: `${expr(e.target, PREC.atom, ctx)}.${e.field}`,
        prec: PREC.atom,
      };

    case "compare":
      return {
        text: `${expr(e.left, PREC.cmp + 1, ctx)} ${cmpOp(e.op)} ${expr(e.right, PREC.cmp + 1, ctx)}`,
        prec: PREC.cmp,
      };

    case "elementOf": {
      /*
       * 右侧是元组或字段。`Array.isArray` 对 `readonly Expr[]` 不收窄，
       * 所以用 `kind` 判别。
       */
      const r = e.right as readonly Expr[] | { readonly kind?: string };
      const right = Array.isArray(r)
        ? `(${(r as readonly Expr[]).map((x) => expr(x, 0, ctx)).join(", ")})`
        : expr(r as Expr, PREC.atom, ctx);
      return {
        text: `${expr(e.left, PREC.cmp + 1, ctx)} elementOf ${right}`,
        prec: PREC.cmp,
      };
    }

    case "isEmpty":
      return {
        text: `${expr(e.left, PREC.atom, ctx)} isEmpty`,
        prec: PREC.cmp,
      };

    case "and":
      return {
        text: e.items.map((x) => expr(x, PREC.and + 1, ctx)).join(" && "),
        prec: PREC.and,
      };

    case "or":
      return {
        text: e.items.map((x) => expr(x, PREC.or + 1, ctx)).join(" || "),
        prec: PREC.or,
      };

    case "not":
      return { text: `!${expr(e.inner, PREC.atom, ctx)}`, prec: PREC.atom };
  }
}

/** 比较算子 → 源码。 */
function cmpOp(op: "eq" | "ne" | "gt" | "gte" | "lt" | "lte"): string {
  switch (op) {
    case "eq": return "==";
    case "ne": return "!=";
    case "gt": return ">";
    case "gte": return ">=";
    case "lt": return "<";
    case "lte": return "<=";
  }
}

/**
 * 模板正文 → 引号包起来的字面量。
 *
 * 优先反引号（单行、简洁）；正文含反引号时用三引号；含 `'''` 时再退回
 * 反引号 —— 两样都含就表达不了。
 */
function templateBody(body: string, ctx: EmitCtx): string {
  const hasTick = body.includes("`");
  const hasTriple = body.includes("'''");

  if (!hasTick) return `\`${body}\``;
  if (!hasTriple) return `'''${body}'''`;

  ctx.errors.push(
    "模板正文同时包含反引号与 `'''`，无法用任何一种引号安全表达。请改写正文。",
  );
  return `\`${body}\``;
}

/* ══════════════ 语句 → 源码 ══════════════ */

interface EmitCtx {
  readonly indent: string;
  readonly comments: boolean;
  /**
   * 生成过程中遇到的**不可表达**情况（递归收集，最后由 `emitFlow` 汇总）。
   *
   * 不用「逐层返回 Result」是因为生成器是深度递归的表达式树：
   * 每一层都要 `if (r.isErr()) return r` 会把分支淹没在样板里。
   * 与 `lower.ts` 的 `this.errors` 是同一个模式。
   */
  readonly errors: string[];
}

/** 一条语句 → 多行源码（不含末尾空行）。 */
function stmt(s: Stmt, depth: number, ctx: EmitCtx): string[] {
  const pad = ctx.indent.repeat(depth);
  const out: string[] = [];

  switch (s.kind) {


    case "assign": {
      const targets = s.targets.map((t) => t.path).join(", ");
      if (ctx.comments) out.push(`${pad}# ${targets} ← 表达式`);
      out.push(`${pad}${targets} = ${expr(s.value, 0, ctx)};`);
      return out;
    }

    case "fail": {
      if (ctx.comments) out.push(`${pad}# 触发失败（${s.mode}）`);
      out.push(`${pad}fail ${s.mode} ${str(s.message)};`);
      return out;
    }

    case "if":
      return ifStmt(s, depth, ctx, pad);
  }
}

/** `promptfn name(params) -> ret: body` */
function promptFnStmt(s: PromptFnStmt, depth: number, ctx: EmitCtx, pad: string): string[] {
  const params = s.params.map((p) => `${p.name}: ${p.bind}`).join(", ");
  const ret = s.returnBind ? ` -> ${s.returnBind}` : "";
  if (s.body.kind === "template") {
    return [`${pad}promptfn ${s.name}(${params})${ret}:`, `${pad}  '''${s.body.body}'''`];
  }
  return [`${pad}promptfn ${s.name}(${params})${ret}: ${expr(s.body.value, 0, ctx)}`];
}

/**
 * `if cond: stmt` —— 单行输出。
 *
 * 没有分支列表、没有大括号：一个 if 只带一条语句，直接写在同一行。
 * 语句本身如果再展开成多行（比如带大段 prompt 正文的赋值），`stmt`
 * 会给出多行数组，这里只把**第一行**接在 `if ... :` 之后，其余行
 * 保持缩进跟下去。
 */
function ifStmt(s: IfStmt, depth: number, ctx: EmitCtx, pad: string): string[] {
  const inner = stmt(s.body, depth + 1, ctx);

  /* 语句为空（不该发生）时至少给出冒号 */
  if (inner.length === 0) return [`${pad}if ${expr(s.cond, 0, ctx)}: ;`];

  const [first, ...rest] = inner;
  /*
   * 第一行去掉它自己的缩进 —— 它现在跟在 `if ...: ` 后面，
   * 缩进由外层 `pad` 决定。用 trimStart 而不是按 indent 长度切，
   * 因为 indent 是可配置的。
   */
  const head = first!.trimStart();
  return [`${pad}if ${expr(s.cond, 0, ctx)}: ${head}`, ...rest];
}

/* ══════════════ 入口 ══════════════ */

/**
 * 把 AST 生成为 `.flow` 源码。
 *
 * 输出可直接交给 `parseFlow`，并应再次通过 `checkFlow`。
 */
export function emitFlow(
  file: FlowFile,
  options: EmitOptions = {},
): Result<string, InvariantError> {
  const ctx: EmitCtx = {
    indent: options.indent ?? "  ",
    comments: options.comments ?? false,
    errors: [],
  };

  const blocks: string[] = [];
  for (const s of file.stmts) {
    blocks.push(stmt(s, 0, ctx).join("\n"));
  }

  /*
   * 有任何不可表达的片段就整体失败 —— 返回半份源码比报错更危险：
   * 调用方会把它存进库，问题要等到运行期才暴露。
   */
  if (ctx.errors.length > 0) return err(ctx.errors.join("；"));
  return ok(blocks.join("\n\n") + "\n");
}

/* ══════════════ pos 辅助（供编辑器用） ══════════════ */

/**
 * 在生成的源码里找某条语句的**字符区间**。
 *
 * 前端做「点节点 → 定位到源码」时需要。做法是重新生成一遍、按语句顺序
 * 累积长度 —— 生成器是确定性的，所以区间稳定。
 *
 * 返回 `{ stmtIndex, start, end }`，`start`/`end` 是字符偏移（左闭右开）。
 */
export function stmtRanges(
  file: FlowFile,
  options: EmitOptions = {},
): Result<{ index: number; start: number; end: number }[], InvariantError> {
  const ctx: EmitCtx = {
    indent: options.indent ?? "  ",
    comments: options.comments ?? false,
    errors: [],
  };

  const out: { index: number; start: number; end: number }[] = [];
  let at = 0;

  file.stmts.forEach((s, index) => {
    const text = stmt(s, 0, ctx).join("\n");
    out.push({ index, start: at, end: at + text.length });
    at += text.length + 2; /* `\n\n` 分隔 */
  });

  if (ctx.errors.length > 0) return err(ctx.errors.join("；"));
  return ok(out);
}

/** 语句的源码位置（报错/高亮用）。 */
export function stmtPos(s: Stmt): Pos {
  return s.pos;
}

/**
 * **任意表达式 → 源码**（供可视化编辑器显示用）。
 *
 * 与 `emitFlow` 走同一个 `expr()`，所以产出的文本与生成的源码**逐字一致**
 * —— 前端拿它填「条件输入框」「表达式输入框」，用户看到的就是源码里的样子。
 *
 * 这也覆盖 `CondExpr`（`if` 的条件）：`expr()` 本就接受两者。
 */
export function exprToSource(e: Expr | CondExpr): Result<string, InvariantError> {
  const ctx: EmitCtx = { indent: "  ", comments: false, errors: [] };
  const text = expr(e, 0, ctx);
  if (ctx.errors.length > 0) return err(ctx.errors.join("；"));
  return ok(text);
}
/* ══════════════ `Cond`（存储形态）→ 源码 ══════════════ */

/** 比较算子（`Cond` 侧）。 */
const COND_OP: Record<string, string> = {
  eq: "==",
  ne: "!=",
  gt: ">",
  gte: ">=",
  lt: "<",
  lte: "<=",
};

/** 字面量 → 源码。 */
function litSrc(v: unknown): string {
  if (v === null || v === undefined) return "null";
  if (typeof v === "string") return str(v);
  if (typeof v === "number" || typeof v === "boolean") return String(v);
  return JSON.stringify(v);
}

/**
 * `Cond` → `if` 条件源码。
 *
 * ## 什么时候用它
 *
 * 以 AST 为主之后，**编辑路径不走这里**。它服务于只读场景：
 *
 *   - 前端从 `definition` 侧读条件做预览 / diff
 *   - 日志、trace 里把 `when` 展示成人能读的表达式
 *
 * ## 一个特殊还原
 *
 * `lower` 把 `if x`（裸 bool 字段）编成 `{field, op:"eq", value:true}`。
 * 这里还原成 `x` —— 更接近原意。
 *
 * ## 无法表达时怎么办
 *
 * `Cond` 是封闭的 8 算子 + all/any/not 组合，全部可表达，不存在
 * 「装不下」的情况。所以本函数**不会返回 null**。
 */
export function condToSource(c: Cond): string {
  if ("all" in c) {
    const parts = c.all.map(condToSource);
    return parts.length === 0 ? "true" : parts.map((p) => wrapCond(p, PREC.and)).join(" && ");
  }
  if ("any" in c) {
    const parts = c.any.map(condToSource);
    return parts.length === 0 ? "false" : parts.map((p) => wrapCond(p, PREC.or)).join(" || ");
  }
  if ("not" in c) {
    const inner = condToSource(c.not);
    /* `!` 只绑原子，组合条件要括号 */
    return /^[A-Za-z_][\w.]*$/.test(inner) ? `!${inner}` : `!(${inner})`;
  }

  /* 左操作数是字面量（`"a" elementOf tags`） */
  if ("literal" in c) {
    const lit = litSrc((c as { literal: unknown }).literal);
    const values = (c as { values?: readonly unknown[] }).values ?? [];
    const op = (c as { op: string }).op;
    return `${lit} ${op === "elementOf" ? "elementOf" : COND_OP[op] ?? op} (${values.map(litSrc).join(", ")})`;
  }

  const op = (c as { op: string }).op;
  const field = (c as { field: string }).field;
  const bang = (c as { nonNull?: boolean }).nonNull === true ? "!" : "";

  /* 一元算子 */
  if (op === "isEmpty") return `${field}${bang} isEmpty`;

  /* 元组形态 */
  if ("values" in c) {
    const values = (c as { values: readonly unknown[] }).values;
    return `${field}${bang} elementOf (${values.map(litSrc).join(", ")})`;
  }

  /* 字段对字段 */
  if ("otherField" in c) {
    const other = (c as { otherField: string }).otherField;
    const otherBang = (c as { otherNonNull?: boolean }).otherNonNull === true ? "!" : "";
    return `${field}${bang} ${COND_OP[op] ?? op} ${other}${otherBang}`;
  }

  const value = (c as { value: unknown }).value;

  /* 还原「裸 bool 字段」 */
  if (op === "eq" && value === true && bang === "") return field;

  return `${field}${bang} ${COND_OP[op] ?? op} ${litSrc(value)}`;
}

/** 组合条件作为子项时需要括号。 */
function wrapCond(s: string, need: number): string {
  const hasLogic = s.includes(" && ") || s.includes(" || ");
  if (!hasLogic) return s;
  return need === PREC.or && s.includes(" && ") ? s : `(${s})`;
}

/* ══════════════ 类型表达式 → 源码 ══════════════ */

/** `FieldType` → `.flow` 类型语法。 */
export function typeToSrc(t: FieldType): string {
  const base = ((): string => {
    switch (t.kind) {
      case "str": return "str";
      case "int": return "int";
      case "float": return "float";
      case "bool": return "bool";
      case "enum": return `enum(${t.values.map((v) => str(v)).join(", ")})`;
      case "array": return `[${typeToSrc(t.items)}]`;
      case "object":
        return `{${Object.entries(t.fields).map(([k, v]) => `${k}: ${typeToSrc(v)}`).join(", ")}}`;
    }
  })();
  return t.nullish ? `${base}?` : base;
}

/**
 * `returns=` 的值 → 源码。
 *
 * parser 把类型语法塞进了 `Expr` 位置，所以入口处要按形状分派：
 * 字面量形态（`string` / `number` / …）是表达式；`kind:"object"` 且
 * `fields` 是 Record 的是类型。
 */
function typeExprSrc(v: unknown): string {
  const e = v as { kind?: string; fields?: unknown; items?: unknown; value?: unknown };
  if (!e || typeof e !== "object") return "str";

  /*
   * 可空性：parser 把 `[...]?` 解析成 `{kind:"array", items, nullish:true}`。
   * 漏掉它，生成的源码就少一个 `?` —— 类型从「可空数组」变「非空数组」，
   * 语义变了（实测在 scene_message_gen 上抓到）。
   */
  const nullish = (e as { nullish?: boolean }).nullish === true ? "?" : "";

  if (e.kind === "array") {
    return `[${typeExprSrc(e.items)}]${nullish}`;
  }
  if (e.kind === "object") {
    const fields = e.fields;
    if (Array.isArray(fields)) {
      return `{${(fields as { key: string; value: unknown }[])
        .map((f) => `${f.key}: ${typeExprSrc(f.value)}`)
        .join(", ")}}`;
    }
    return `{${Object.entries(fields as Record<string, unknown>)
      .map(([k, val]) => `${k}: ${typeExprSrc(val)}`)
      .join(", ")}}${nullish}`;
  }
  /* 标量类型名（含 `?`） */
  const name = (e as { kind?: string }).kind;
  if (name === "str" || name === "int" || name === "float" || name === "bool") {
    return `${name}${nullish}`;
  }
  /* 其余按完整 FieldType 处理（enum 等） */
  return typeToSrc(e as unknown as FieldType);
}
