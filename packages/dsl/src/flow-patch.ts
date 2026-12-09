/**
 * **可视化修改：AST 上的有限操作**。
 *
 * ## 为什么是「改 AST 再整份重生成」，不是「定点替换源码」
 *
 * 定点替换需要精确的「语句 ↔ 源码区间」映射。但 AST 的 `pos` 只有**起始
 * 位置**，不足以定位一条语句的完整范围（prompt 正文可能跨几十行）。
 *
 * 而整份重生成**不会丢信息**，因为：
 *
 *   - 注释不在 AST 里，生成时按节点重新生成
 *   - `use` 拆分在编译期已展开，展开后的源码本身是完整的
 *   - 排版由生成器统一
 *
 * ## 语句路径（新语法下非常简单）
 *
 * ```text
 * "0"    第 1 条顶层语句
 * "5"    第 6 条（如果它是 if，就是那个 if）
 * "5.0"  if 体内那条语句（唯一的一条 —— 因为 if 只带一条语句）
 * "5.0.1" 再往里（if 套 if 虽然语法禁止，但路径解析仍支持）
 * ```
 *
 * 与旧版的区别：**没有「分支下标」这一层**。旧版 `if` 有 N 个分支，
 * 路径是 `语句.分支.体内语句`（`"5.1.0"`）；现在 `if` 只有一条体，
 * 路径就是 `语句.0.…`（`"5.0"`）。
 *
 * ## 支持的操作
 *
 * 只做「改属性值」。**不做拖拽建图** —— 那等于重写编辑器，而且生成出来
 * 的源码未必是作者想要的写法。
 */

import type { CondExpr, FlowFile, IfStmt, Stmt, TypeExpr } from "./ast.js";
import { emitFlow } from "./emit.js";
import { parseExprCode, parseFlow } from "./parser.js";
import type { EmitOptions } from "./emit.js";

/** 操作失败的原因。 */
export interface PatchError {
  readonly stmt?: string;
  readonly message: string;
}

/**
 * 判别「是不是错误」。
 *
 * ## 为什么不能用 `"message" in v`
 *
 * `FailStmt` **本身就有 `message` 字段**（`fail retryable "..."` 的消息），
 * 曾经用 `"message" in found` 判断「查找是否失败」—— 遇到 fail 语句时
 * 直接把语句本身当成错误返回，`setFail` 永远改不了。实测踩到。
 *
 * 可靠的判据：语句必带 `kind`，`PatchError` 从不带。
 */
function isStmtError(v: Stmt | PatchError): v is PatchError {
  return !("kind" in v);
}

/** 判别「语句列表 walk 是不是返回了错误」。 */
function isStmtListError(v: readonly Stmt[] | PatchError): v is PatchError {
  return !Array.isArray(v);
}

/** 判别「是不是错误」（FlowFile 版本：文件必有 `stmts`）。 */
function isFileError(v: FlowFile | PatchError): v is PatchError {
  return !("stmts" in v);
}

/** 一次可视化修改。 */
export type PatchOp =
  /**
   * **改左侧目标**（assign / prompt / llm 都支持）。
   *
   * `target` 是新的左值路径：`output.text` 写响应字段，`planning` 写局部
   * 变量。
   */
  | { readonly kind: "setTarget"; readonly stmt: string; readonly target: string }
  /**
   * **改 llm 调用的全部参数**（只给要改的，其余保持不变）。
   *
   * `mode` 切 text / object；`returns` 是 `{...}` 类型语法源码；
   * `profile` / `model` / `fallbackModel` / `maxAttempts` / `backoffMs`
   * 是重试与模型策略。空串表示「删掉这个参数」。
   */
  | {
      readonly kind: "setLlm";
      readonly stmt: string;
      readonly mode?: "text" | "object";
      readonly profile?: string;
      readonly model?: string;
      readonly fallbackModel?: string;
      readonly maxAttempts?: string;
      readonly backoffMs?: string;
      readonly returns?: string;
    }
  /** 改 llm 的 profile（旧接口，保留兼容）。 */
  | { readonly kind: "setLlmProfile"; readonly stmt: string; readonly profile: string }
  | { readonly kind: "setCond"; readonly stmt: string; readonly cond: string }
  | { readonly kind: "removeStmt"; readonly stmt: string }
  /** 把右侧表达式整体换成文本（`expr` / `value` / `call` 类节点用）。 */
  | { readonly kind: "setExpr"; readonly stmt: string; readonly expr: string }
  /** 改 `fail` 的模式与消息。 */
  | {
      readonly kind: "setFail";
      readonly stmt: string;
      readonly mode?: "critical" | "retryable";
      readonly message?: string;
    }
  /**
   * **新增一条语句**。
   *
   * `at` 是插入位置：`"end"` = 追加到末尾；数字路径 = 插到那条语句**之后**。
   * `source` 是要插入的 `.flow` 语句源码（含分号）。
   *
   * 为什么接收源码而不是结构化字段：新增的语句种类很多（prompt / llm /
   * 函数 / 赋值 / fail），每种的可编辑项不同。让前端给一份合法源码，
   * 后端解析后插入 —— 比定义一套「新增语句的 DSL」简单得多，而且
   * 前端可以复用同一个「表达式编辑器」。
   */
  | {
      readonly kind: "addStmt";
      /** `"end"` 或某条语句的 id（插到它之后）。 */
      readonly at: string;
      /** 语句源码（必须是一条完整语句，含分号）。 */
      readonly source: string;
      /** 可选条件（新增时直接带上 `if`）。 */
      readonly cond?: string | null;
    };

/* ══════════════ 路径 ══════════════ */

type Path = number[];

function parsePath(id: string): Path | null {
  const parts = id.split(".").map(Number);
  return parts.every((p) => Number.isInteger(p) && p >= 0) ? parts : null;
}

/**
 * 按路径找语句。
 *
 * 路径段的含义**交替**推进：
 *
 * ```text
 * 语句列表里取 [idx]  →  得到语句（可能是 if）
 *   若是 if 且还有后续段  →  下一段是 if 体内的下标（只能是 0）
 * ```
 *
 * 因为 `if` 只带**一条**语句，体下标恒为 0 —— 但路径里仍写出来，
 * 好处是 `"5.0"` 一眼能看出「5 是 if， 是它体内的语句」。
 */
function findStmt(file: FlowFile, path: Path): Stmt | PatchError {
  const id = path.join(".");
  let list: readonly Stmt[] = file.stmts;
  let pos = 0;

  for (;;) {
    const idx = path[pos];
    if (idx === undefined) return { stmt: id, message: "路径不完整" };

    const s = list[idx];
    if (!s) return { stmt: id, message: `第 ${idx} 条语句不存在` };

    /* 没有更多段 → 就是它 */
    if (pos === path.length - 1) return s;

    /* 还有段 → 必须是 if，下一段是体内的下标（恒为 0） */
    if (s.kind !== "if") {
      return { stmt: id, message: `${s.kind} 语句没有子语句` };
    }
    const bodyIdx = path[pos + 1];
    if (bodyIdx !== 0) {
      return { stmt: id, message: `if 只有一条体语句，下标只能是 0（收到 ${bodyIdx}）` };
    }

    /*
     * 进入 if 体。体是一个**单元素列表**，元素下标恒为 0，
     * 所以下一个 pos 已经指向体内那条语句 —— 不用再 +1。
     *
     *   path = [1, 0]  →  pos=0 取到 if，pos+1=0 是体下标，
     *                     进体后 pos=2，等于 length → 返回体内语句
     */
    list = [s.body];
    pos += 2;
    if (pos === path.length) return s.body;
    if (pos > path.length) {
      return { stmt: id, message: "路径指向 if 本身，请少写一段" };
    }
  }
}

/**
 * 在指定路径上**重建** file。
 *
 * `visit` 收到目标语句，返回替换后的语句（或 `null` 表示删除）。
 * 其余节点原样保留 —— 只重建路径上那几层，其余共享引用。
 */
function rewrite(
  file: FlowFile,
  path: Path,
  visit: (stmt: Stmt) => Stmt | null,
): FlowFile | PatchError {
  if (path.length === 0) return { message: "路径为空" };

  const walkList = (list: readonly Stmt[], depth: number): readonly Stmt[] | PatchError => {
    const idx = path[depth]!;
    const target = list[idx];
    if (!target) return { stmt: path.join("."), message: `第 ${idx} 条语句不存在` };

    /* 最后一层：访问目标 */
    if (depth === path.length - 1) {
      const next = visit(target);
      if (next === null) return list.filter((_, i) => i !== idx);
      return list.map((s, i) => (i === idx ? next : s));
    }

    /* 还需要往下走 —— 只有 if 有子语句 */
    if (target.kind !== "if") {
      return { stmt: path.join("."), message: `${target.kind} 语句没有子语句` };
    }
    const bodyIdx = path[depth + 1];
    if (bodyIdx !== 0) {
      return { stmt: path.join("."), message: `if 只有一条体语句，下标只能是 0` };
    }

    /*
     * 体内是单元素列表，元素下标恒为 0。这里直接访问 `target.body`，
     * 不需要再走一层 walkList（那是为多元素列表准备的）。
     */
    const innerDepth = depth + 2;
    if (innerDepth > path.length) {
      return { stmt: path.join("."), message: "路径指向 if 本身，不是体内语句" };
    }
    if (innerDepth === path.length) {
      /*
       * 正好指向 if 体内那条语句。
       *
       * **删掉它等于删掉整个 if** —— `if` 不能没有体（语法上 `if c:`
       * 后面必须跟一条语句）。所以 `visit` 返回 null 时，把 if 一起删掉。
       */
      const next = visit(target.body);
      if (next === null) return list.filter((_, i) => i !== idx);
      return list.map((s, i) => (i === idx ? { ...target, body: next } : s));
    }

    const body = walkList([target.body], innerDepth);
    if (isStmtListError(body)) return body;

    const rebuilt: IfStmt = { ...target, body: body[0]! };
    return list.map((s, i) => (i === idx ? rebuilt : s));
  };

  const stmts = walkList(file.stmts, 0);
  if (isStmtListError(stmts)) return stmts;
  return { ...file, stmts };
}

/* ══════════════ 各操作 ══════════════ */

/** 改 llm 调用的 profile。 */
function setLlmProfile(
  file: FlowFile,
  op: { stmt: string; profile: string },
): FlowFile | PatchError {
  const path = parsePath(op.stmt);
  if (!path) return { stmt: op.stmt, message: "语句 id 不合法" };

  const found = findStmt(file, path);
  if (isStmtError(found)) return found;

  if (found.kind !== "assign" || found.value.kind !== "call" || !found.value.fn.startsWith("llm.")) {
    return { stmt: op.stmt, message: "这条语句的右侧不是 llm 调用" };
  }

  return rewrite(file, path, (s) => {
    if (s.kind !== "assign" || s.value.kind !== "call") return s;
    const args = s.value.args.map((a) =>
      a.name === "profile"
        ? { ...a, value: { kind: "string" as const, value: op.profile, pos: a.pos } }
        : a,
    );
    return { ...s, value: { ...s.value, args } };
  });
}

/**
 * **改左侧目标**。
 *
 * 语法保证 `assign` 只有一个目标（多目标解包已从语言中移除）。
 */
function setTarget(
  file: FlowFile,
  op: { stmt: string; target: string },
): FlowFile | PatchError {
  const path = parsePath(op.stmt);
  if (!path) return { stmt: op.stmt, message: "语句 id 不合法" };

  const target = op.target.trim();
  if (!target) return { stmt: op.stmt, message: "目标字段不能为空" };
  /* 只接受点分路径（`output.text` / `planning`），不接受任意表达式 */
  if (!/^[A-Za-z_]\w*(\.[A-Za-z_]\w*)*$/.test(target)) {
    return { stmt: op.stmt, message: `目标字段不合法：${target}` };
  }

  const found = findStmt(file, path);
  if (isStmtError(found)) return found;
  if (found.kind !== "assign") {
    return { stmt: op.stmt, message: "只有赋值语句能改左侧目标" };
  }
  if (found.targets.length > 1) {
    /* 语法层已禁止，走到这里说明 AST 被手搓过 */
    return { stmt: op.stmt, message: "赋值左侧只能是单个目标" };
  }

  return rewrite(file, path, (s) =>
    s.kind === "assign" && s.targets.length === 1
      ? {
          ...s,
          targets: [{ path: target, pos: s.targets[0]!.pos }],
        }
      : s,
  );
}

/**
 * **改 llm 调用的全部参数**（只给要改的）。
 *
 * 空串表示「删掉这个参数」—— 与「保持原值」不同，所以用 `undefined`
 * 表示「没提到」，`""` 表示「清空」。
 */
function setLlm(
  file: FlowFile,
  op: {
    stmt: string;
    mode?: "text" | "object";
    profile?: string;
    model?: string;
    fallbackModel?: string;
    maxAttempts?: string;
    backoffMs?: string;
    returns?: string;
  },
): FlowFile | PatchError {
  const path = parsePath(op.stmt);
  if (!path) return { stmt: op.stmt, message: "语句 id 不合法" };

  const found = findStmt(file, path);
  if (isStmtError(found)) return found;
  if (found.kind !== "assign" || found.value.kind !== "call" || !found.value.fn.startsWith("llm.")) {
    return { stmt: op.stmt, message: "这条语句的右侧不是 llm 调用" };
  }
  const call = found.value;

  /* 切模式：改函数名，其余参数原样保留 */
  const fn = op.mode === "object" ? "llm.object" : op.mode === "text" ? "llm.text" : call.fn;

  /*
   * 逐参数重建：`undefined` = 不动；`""` = 删除；其它 = 设成该值。
   *
   * 位置信息沿用旧参数（如果有），否则用调用表达式的 pos ——
   * 报错时至少能指到这条语句。
   */
  const keep = (name: string): boolean => {
    const next =
      name === "profile" ? op.profile
      : name === "model" ? op.model
      : name === "fallbackModel" ? op.fallbackModel
      : name === "maxAttempts" ? op.maxAttempts
      : name === "backoffMs" ? op.backoffMs
      : undefined;
    /* undefined 保留原参数；空串删除 */
    return next === undefined || next !== "";
  };

  const existing = new Map(call.args.map((a) => [a.name, a]));
  const pos = call.pos;

  const makeArg = (name: string, text: string) => {
    if (name === "backoffMs") {
      const nums = text
        .split(",")
        .map((x) => Number(x.trim()))
        .filter((n) => Number.isFinite(n));
      return {
        name,
        value: {
          kind: "array" as const,
          items: nums.map((n) => ({ kind: "number" as const, value: n, pos })),
          pos,
        },
        pos: existing.get(name)?.pos ?? pos,
      };
    }
    if (name === "maxAttempts") {
      const n = Number(text.trim());
      /* 非数字 → 交回调用方转成 PatchError（业务层不抛） */
      if (!Number.isFinite(n)) return null;
      return {
        name,
        value: { kind: "number" as const, value: n, pos },
        pos: existing.get(name)?.pos ?? pos,
      };
    }
    return {
      name,
      value: { kind: "string" as const, value: text, pos },
      pos: existing.get(name)?.pos ?? pos,
    };
  };

  const texts: Record<string, string | undefined> = {
    profile: op.profile,
    model: op.model,
    fallbackModel: op.fallbackModel,
    maxAttempts: op.maxAttempts,
    backoffMs: op.backoffMs,
  };

  const args: (typeof call.args)[number][] = [];
  /* 先按原顺序走一遍，保留/替换/删除 */
  for (const a of call.args) {
    if (!keep(a.name)) continue;
    const next = texts[a.name];
    if (next === undefined) {
      args.push(a);
      continue;
    }
    const made = makeArg(a.name, next);
    if (made === null) {
      return { stmt: op.stmt, message: `${a.name} 的值不合法：${next}` };
    }
    args.push(made);
  }
  /* 再补上原来没有、这次新给的参数 */
  for (const [name, text] of Object.entries(texts)) {
    if (text === undefined || text === "") continue;
    if (existing.has(name)) continue;
    const made = makeArg(name, text);
    if (made === null) {
      return { stmt: op.stmt, message: `${name} 的值不合法：${text}` };
    }
    args.push(made);
  }

  /*
   * `returns` 单独处理（它是类型，不在 args 里）：
   *   undefined = 不动；"" = 删除；其它 = 解析成 TypeExpr 后设上。
   */
  let nextReturns: { type: import("./ast.js").TypeExpr; pos: import("./ast.js").Pos } | undefined =
    call.returns;
  if (op.returns !== undefined) {
    if (op.returns === "") {
      nextReturns = undefined;
    } else {
      const t = parseTypeExpr(op.returns);
      if (!t) {
        return { stmt: op.stmt, message: `returns 的值不合法：${op.returns}` };
      }
      nextReturns = { type: t, pos: call.returns?.pos ?? call.pos };
    }
  }

  return rewrite(file, path, (s) =>
    s.kind === "assign" && s.value.kind === "call"
      ? {
          ...s,
          value: {
            ...s.value,
            fn,
            args,
            ...(nextReturns !== undefined ? { returns: nextReturns } : {}),
          },
        }
      : s,
  );
}

/** 把 `{a: str}` 这种类型语法解析成 AST 的类型表达式。 */
function parseTypeExpr(text: string): TypeExpr | null {
  /*
   * 类型语法没法单独 parse —— 借一条假语句 `x = f(returns=...)` 解出来。
   * 解析失败返回 null，由 `setLlm` 转成 PatchError（业务层不抛）。
   */
  const probe = `x = f(returns=${text});`;
  const r = parseFlow(probe);
  if (r.isErr()) return null;
  const st = r.value.stmts[0];
  if (st?.kind !== "assign" || st.value.kind !== "call") return null;
  return st.value.returns?.type ?? null;
}

/** 把赋值语句的右侧换成新表达式。 */
function setExpr(
  file: FlowFile,
  op: { stmt: string; expr: string },
): FlowFile | PatchError {
  const path = parsePath(op.stmt);
  if (!path) return { stmt: op.stmt, message: "语句 id 不合法" };

  const found = findStmt(file, path);
  if (isStmtError(found)) return found;
  if (found.kind !== "assign") {
    return { stmt: op.stmt, message: "只有赋值语句能改右侧表达式" };
  }

  const parsed = parseExprCode(op.expr);
  if (parsed.isErr()) {
    return {
      stmt: op.stmt,
      message: `表达式解析失败：${parsed.error.diagnostics[0]?.message ?? "未知"}`,
    };
  }

  return rewrite(file, path, (s) =>
    s.kind === "assign" ? { ...s, value: parsed.value } : s,
  );
}

/** 改 `fail` 的模式和消息。 */
function setFail(
  file: FlowFile,
  op: { stmt: string; mode?: "critical" | "retryable"; message?: string },
): FlowFile | PatchError {
  const path = parsePath(op.stmt);
  if (!path) return { stmt: op.stmt, message: "语句 id 不合法" };

  const found = findStmt(file, path);
  if (isStmtError(found)) return found;
  if (found.kind !== "fail") return { stmt: op.stmt, message: "这条语句不是 fail" };

  return rewrite(file, path, (s) => {
    if (s.kind !== "fail") return s;
    const message = op.message ?? s.message;
    return {
      ...s,
      mode: op.mode ?? s.mode,
      message,
      /*
       * 消息改了，`{field}` 插值也要重算 —— 否则 checker 会按旧的
       * 插值列表去校验字段，改出来的 `{x}` 不被识别为引用。
       */
      interpolates: extractInterpolations(message),
    };
  });
}

/** 删一条语句。 */
function removeStmt(file: FlowFile, op: { stmt: string }): FlowFile | PatchError {
  const path = parsePath(op.stmt);
  if (!path) return { stmt: op.stmt, message: "语句 id 不合法" };
  return rewrite(file, path, () => null);
}

/**
 * 改 `if` 的条件。
 *
 * ## 为什么不做「生成源码后替换文本」
 *
 * 曾经用 `source.split(/\n\n+/)` 按顶层语句块定位再替换 `if <cond>`。
 * 这个做法**是错的**：prompt 正文本身含空行（Markdown 段落），
 * 一块语句内部就有 `\n\n`，split 出来的下标与语句序号完全对不上。
 *
 * 现在条件文本用 `parseExprCode` 解析成 AST，直接改 `IfStmt.cond`。
 * 语义（字段是否存在、算子能否编码）交给调用方的 `compileSource`。
 */
function setCond(
  file: FlowFile,
  op: { stmt: string; cond: string },
): FlowFile | PatchError {
  const path = parsePath(op.stmt);
  if (!path) return { stmt: op.stmt, message: "语句 id 不合法" };

  const parsed = parseExprCode(op.cond);
  if (parsed.isErr()) {
    return {
      stmt: op.stmt,
      message: `条件解析失败：${parsed.error.diagnostics[0]?.message ?? "未知"}`,
    };
  }
  const cond = parsed.value as CondExpr;

  const found = findStmt(file, path);
  if (isStmtError(found)) return found;
  if (found.kind !== "if") return { stmt: op.stmt, message: "这条语句不是 if" };

  return rewrite(file, path, (s) => (s.kind === "if" ? { ...s, cond } : s));
}

/** 从 `fail` 消息里抽出 `{field}` 插值。 */
function extractInterpolations(message: string): readonly string[] {
  const out: string[] = [];
  const re = /\{([^{}]+)\}/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(message)) !== null) out.push(m[1]!.trim());
  return out;
}

/* ══════════════ 入口 ══════════════ */

/**
 * 应用一次可视化修改，返回**新源码**。
 *
 * 调用方拿到源码后走 `PUT /source` 保存（后端会重新编译校验）。
 */
/**
 * **插入一条新语句**。
 *
 * ## 为什么要先解析源码
 *
 * 新增的语句种类多（prompt / llm / 函数调用 / 赋值 / fail），每种的
 * 可编辑项不同。与其定义一套「新增语句的 DSL」，不如让前端给一份
 * 合法源码 —— 后端用同一个 parser 解析、校验，再插进 AST。
 *
 * 解析失败（语法错、不是单条语句）直接 400，**不猜测意图**。
 */
function addStmt(
  file: FlowFile,
  op: { at: string; source: string; cond?: string | null },
): FlowFile | PatchError {
  /* ① 解析要插入的源码 —— 必须恰好一条语句 */
  const parsed = parseFlow(op.source);
  if (parsed.isErr()) {
    return {
      stmt: op.at,
      message: `新语句解析失败：${parsed.error.diagnostics[0]?.message ?? "未知"}`,
    };
  }
  if (parsed.value.stmts.length !== 1) {
    return {
      stmt: op.at,
      message: `新增语句必须恰好一条，收到 ${parsed.value.stmts.length} 条`,
    };
  }

  let insert: Stmt = parsed.value.stmts[0]!;

  /* ② 可选条件：包一层 if */
  if (op.cond !== undefined && op.cond !== null && op.cond.trim() !== "") {
    const condParsed = parseExprCode(op.cond);
    if (condParsed.isErr()) {
      return {
        stmt: op.at,
        message: `条件解析失败：${condParsed.error.diagnostics[0]?.message ?? "未知"}`,
      };
    }
    insert = {
      kind: "if",
      cond: condParsed.value as CondExpr,
      body: insert,
      pos: insert.pos,
    };
  }

  /* ③ 插到末尾 */
  if (op.at === "end") {
    return { ...file, stmts: [...file.stmts, insert] };
  }

  /* ④ 插到某条语句之后 —— 复用 rewrite 的路径定位 */
  const path = parsePath(op.at);
  if (!path) return { stmt: op.at, message: "插入位置 id 不合法" };

  const found = findStmt(file, path);
  if (isStmtError(found)) return found;

  /*
   * 顶层语句：直接插在它后面（同一层列表）。
   *
   * 嵌套在 if 体内的语句不支持「之后插入」—— if 只带一条语句，
   * 插进去就变成两条，属于结构改变，让作者显式改源码更清楚。
   */
  if (path.length !== 1) {
    return {
      stmt: op.at,
      message: "只支持插到**顶层**语句之后（if 体内只有一条语句）",
    };
  }

  const idx = path[0]!;
  const next = [...file.stmts];
  next.splice(idx + 1, 0, insert);
  return { ...file, stmts: next };
}

export function applyOp(
  file: FlowFile,
  op: PatchOp,
  options: EmitOptions = {},
):
  | { readonly source: string }
  | { readonly error: PatchError } {
  switch (op.kind) {
    case "setTarget": {
      const r = setTarget(file, op);
      if (isFileError(r)) return { error: r };
      const out = emitFlow(r, options);
      if (out.isErr()) return { error: { message: out.error } };
      return { source: out.value };
    }
    case "setLlm": {
      const r = setLlm(file, op);
      if (isFileError(r)) return { error: r };
      const out = emitFlow(r, options);
      if (out.isErr()) return { error: { message: out.error } };
      return { source: out.value };
    }
    case "setLlmProfile": {
      const r = setLlmProfile(file, op);
      if (isFileError(r)) return { error: r };
      /*
       * `emitFlow` 返回 Result —— 生成失败（模板正文同时含两种引号等）
       * 转成 PatchError，让编辑器显示原因，而不是抛出崩掉整个请求。
       */
      const out = emitFlow(r, options);
      if (out.isErr()) return { error: { message: out.error } };
      return { source: out.value };
    }
    case "removeStmt": {
      const r = removeStmt(file, op);
      if (isFileError(r)) return { error: r };
      /*
       * `emitFlow` 返回 Result —— 生成失败（模板正文同时含两种引号等）
       * 转成 PatchError，让编辑器显示原因，而不是抛出崩掉整个请求。
       */
      const out = emitFlow(r, options);
      if (out.isErr()) return { error: { message: out.error } };
      return { source: out.value };
    }
    case "setExpr": {
      const r = setExpr(file, op);
      if (isFileError(r)) return { error: r };
      /*
       * `emitFlow` 返回 Result —— 生成失败（模板正文同时含两种引号等）
       * 转成 PatchError，让编辑器显示原因，而不是抛出崩掉整个请求。
       */
      const out = emitFlow(r, options);
      if (out.isErr()) return { error: { message: out.error } };
      return { source: out.value };
    }
    case "setFail": {
      const r = setFail(file, op);
      if (isFileError(r)) return { error: r };
      /*
       * `emitFlow` 返回 Result —— 生成失败（模板正文同时含两种引号等）
       * 转成 PatchError，让编辑器显示原因，而不是抛出崩掉整个请求。
       */
      const out = emitFlow(r, options);
      if (out.isErr()) return { error: { message: out.error } };
      return { source: out.value };
    }
    case "addStmt": {
      const r = addStmt(file, op);
      if (isFileError(r)) return { error: r };
      const out = emitFlow(r, options);
      if (out.isErr()) return { error: { message: out.error } };
      return { source: out.value };
    }
    case "setCond": {
      const r = setCond(file, op);
      if (isFileError(r)) return { error: r };
      /*
       * `emitFlow` 返回 Result —— 生成失败（模板正文同时含两种引号等）
       * 转成 PatchError，让编辑器显示原因，而不是抛出崩掉整个请求。
       */
      const out = emitFlow(r, options);
      if (out.isErr()) return { error: { message: out.error } };
      return { source: out.value };
    }
  }
}

/* ══════════════ 结构视图 ══════════════ */

export interface StmtNode {
  id: string;
  kind: Stmt["kind"];
  label: string;
  editable: string[];
  /** `if` 的条件源码（供前端显示）。 */
  cond?: string | null;
}

export function structureOf(file: FlowFile): StmtNode[] {
  const out: StmtNode[] = [];

  const walk = (list: readonly Stmt[], prefix: string): void => {
    list.forEach((s, i) => {
      const id = prefix === "" ? String(i) : `${prefix}.${i}`;
      const base = { id, kind: s.kind };

      switch (s.kind) {
        case "assign": {
          const targets = s.targets.map((t) => t.path).join(", ");
          const isLlm = s.value.kind === "call" && s.value.fn.startsWith("llm.");
          const isTpl = s.value.kind === "template";
          const editable = [
            ...(isTpl ? (["promptBody"] as const) : []),
            ...(isLlm ? (["llmProfile"] as const) : []),
            "setExpr",
            "removeStmt",
          ];
          out.push({
            ...base,
            label: `${targets} = ${isLlm ? (s.value as { fn: string }).fn + "(…)" : isTpl ? "prompt …" : "…"}`,
            editable,
          });
          return;
        }
        case "fail":
          out.push({ ...base, label: `fail ${s.mode}`, editable: ["setFail", "removeStmt"] });
          return;
        case "if": {
          /* if 自己是一张卡片，体内那条语句跟随其后 */
          out.push({
            ...base,
            label: "if",
            editable: ["cond", "removeStmt"],
            cond: null, /* 由 ast-graph 填真实源码 */
          });
          /*
           * `walk` 自己会拼 `${prefix}.${i}`（`prefix === ""` 时直接 `${i}`）。
           * 所以传 `id` 就得到 `${id}.0` —— 与 applyOp 的路径一致。
           *
           * 传 `${id}.` 会变成 `0..0`，传 `${id}.0` 会变成 `0.0.0`，
           * 两种都对不上。
           */
          walk([s.body], id);
          return;
        }
      }
    });
  };

  walk(file.stmts, "");
  return out;
}