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

import type { Cond, FieldType } from "@silvermelon233/cflows-schema";
import type {
  AssignStmt,
  CondExpr,
  Expr,
  FailStmt,
  FlowFile,
  HelperStmt,
  IfStmt,
  InputStmt,
  Pos,
  Stmt,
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

/** 数字（`-0`、`Infinity` 这类不该出现在 AST 里，兜底转成字面量）。 */
function num(n: number): string {
  if (!Number.isFinite(n)) throw new Error(`无法生成非有限数字：${n}`);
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
function expr(e: Expr | CondExpr, parentPrec = 0): string {
  const { text, prec } = exprPrec(e);
  return paren(text, prec, parentPrec);
}

function exprPrec(e: Expr | CondExpr): { text: string; prec: number } {
  switch (e.kind) {
    case "string":
      return { text: str(e.value), prec: PREC.atom };
    case "number":
      return { text: num(e.value), prec: PREC.atom };
    case "bool":
      return { text: String(e.value), prec: PREC.atom };
    case "null":
      return { text: "null", prec: PREC.atom };

    case "array":
      return {
        text: `[${e.items.map((x) => expr(x)).join(", ")}]`,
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
            .map((f) => `${f.key}: ${expr(f.value)}`)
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
        return /^\d+$/.test(a.name) ? expr(a.value) : `${a.name}=${expr(a.value)}`;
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
          ? `.format(${e.format.map((f) => `${f.name} = ${expr(f.value)}`).join(", ")})`
          : "";
      const body = templateBody(e.body);
      return { text: `prompt ${body}${fmt}`, prec: PREC.atom };
    }

    case "arith": {
      const p = arithPrec(e.op);
      /* `**` 右结合：右侧同优先级不再加括号 */
      const rightPrec = e.op === "**" ? p : p + 1;
      return {
        text: `${expr(e.left, p)} ${e.op} ${expr(e.right, rightPrec)}`,
        prec: p,
      };
    }

    case "concat": {
      const p = PREC.concat;
      return {
        text: `${expr(e.left, p)} ${e.op} ${expr(e.right, p + 1)}`,
        prec: p,
      };
    }

    case "index":
      return {
        text: `${expr(e.target, PREC.atom)}[${expr(e.index)}]`,
        prec: PREC.atom,
      };

    case "slice": {
      const start = e.start ? expr(e.start) : "";
      const end = e.end ? expr(e.end) : "";
      return {
        text: `${expr(e.target, PREC.atom)}[${start}:${end}]`,
        prec: PREC.atom,
      };
    }

    case "attr":
      return {
        text: `${expr(e.target, PREC.atom)}.${e.field}`,
        prec: PREC.atom,
      };

    case "compare":
      return {
        text: `${expr(e.left, PREC.cmp + 1)} ${cmpOp(e.op)} ${expr(e.right, PREC.cmp + 1)}`,
        prec: PREC.cmp,
      };

    case "elementOf": {
      /*
       * 右侧是元组或字段。`Array.isArray` 对 `readonly Expr[]` 不收窄，
       * 所以用 `kind` 判别。
       */
      const r = e.right as readonly Expr[] | { readonly kind?: string };
      const right = Array.isArray(r)
        ? `(${(r as readonly Expr[]).map((x) => expr(x)).join(", ")})`
        : expr(r as Expr, PREC.atom);
      return {
        text: `${expr(e.left, PREC.cmp + 1)} elementOf ${right}`,
        prec: PREC.cmp,
      };
    }

    case "isEmpty":
      return {
        text: `${expr(e.left, PREC.atom)} isEmpty`,
        prec: PREC.cmp,
      };

    case "and":
      return {
        text: e.items.map((x) => expr(x, PREC.and + 1)).join(" && "),
        prec: PREC.and,
      };

    case "or":
      return {
        text: e.items.map((x) => expr(x, PREC.or + 1)).join(" || "),
        prec: PREC.or,
      };

    case "not":
      return { text: `!${expr(e.inner, PREC.atom)}`, prec: PREC.atom };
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
function templateBody(body: string): string {
  const hasTick = body.includes("`");
  const hasTriple = body.includes("'''");

  if (!hasTick) return `\`${body}\``;
  if (!hasTriple) return `'''${body}'''`;

  throw new Error(
    "模板正文同时包含反引号与 `'''`，无法用任何一种引号安全表达。请改写正文。",
  );
}

/* ══════════════ 语句 → 源码 ══════════════ */

interface EmitCtx {
  readonly indent: string;
  readonly comments: boolean;
}

/** 一条语句 → 多行源码（不含末尾空行）。 */
function stmt(s: Stmt, depth: number, ctx: EmitCtx): string[] {
  const pad = ctx.indent.repeat(depth);
  const out: string[] = [];

  switch (s.kind) {
    case "input": {
      if (ctx.comments) out.push(`${pad}# 把请求体挂到 ${s.field}`);
      const body = s.bodyPath && s.bodyPath !== s.field ? s.bodyPath : "";
      out.push(`${pad}input ${s.field}${body ? ` ${body}` : ""};`);
      return out;
    }

    case "helper": {
      if (ctx.comments) out.push(`${pad}# 模板宏：${s.name}(${s.params.join(", ")})`);
      const body = templateMacroBody(s.body);
      out.push(`${pad}helper ${s.name}(${s.params.join(", ")}) ${body};`);
      return out;
    }

    case "assign": {
      const targets = s.targets.map((t) => t.path).join(", ");
      if (ctx.comments) out.push(`${pad}# ${targets} ← 表达式`);
      out.push(`${pad}${targets} = ${expr(s.value)};`);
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

/** 宏体也是模板正文。 */
function templateMacroBody(body: string): string {
  return templateBody(body);
}

/**
 * `if / else if / else` —— 直接用 `branches` 还原，不需要任何推断。
 */
function ifStmt(s: IfStmt, depth: number, ctx: EmitCtx, pad: string): string[] {
  const out: string[] = [];

  s.branches.forEach((b, i) => {
    /*
     * 首个分支是 `if`，后续带条件的是 `else if`，不带条件的是 `else`。
     *
     * 输出风格：`} else {` 与上一分支的闭合括号**同一行** —— 这是
     * `.flow` 里通行的写法，也更接近手写源码。
     */
    if (i === 0) {
      out.push(`${pad}if ${expr(b.cond!)} {`);
    } else if (b.cond !== undefined) {
      out.push(`${pad}} else if ${expr(b.cond)} {`);
    } else {
      out.push(`${pad}} else {`);
    }

    for (const inner of b.body) {
      out.push(...stmt(inner, depth + 1, ctx));
    }
  });

  /* 闭合最后一个分支 */
  out.push(`${pad}}`);

  return out;
}

/* ══════════════ 入口 ══════════════ */

/**
 * 把 AST 生成为 `.flow` 源码。
 *
 * 输出可直接交给 `parseFlow`，并应再次通过 `checkFlow`。
 */
export function emitFlow(file: FlowFile, options: EmitOptions = {}): string {
  const ctx: EmitCtx = {
    indent: options.indent ?? "  ",
    comments: options.comments ?? false,
  };

  const blocks: string[] = [];
  for (const s of file.stmts) {
    blocks.push(stmt(s, 0, ctx).join("\n"));
  }

  return blocks.join("\n\n") + "\n";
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
): { index: number; start: number; end: number }[] {
  const ctx: EmitCtx = {
    indent: options.indent ?? "  ",
    comments: options.comments ?? false,
  };

  const out: { index: number; start: number; end: number }[] = [];
  let at = 0;

  file.stmts.forEach((s, index) => {
    const text = stmt(s, 0, ctx).join("\n");
    out.push({ index, start: at, end: at + text.length });
    at += text.length + 2; /* `\n\n` 分隔 */
  });

  return out;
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
export function exprToSource(e: Expr | CondExpr): string {
  return expr(e);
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
