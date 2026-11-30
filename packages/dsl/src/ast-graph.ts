/**
 * **AST 语句 → 图节点**。
 *
 * ## 为什么图要画 AST，不是 StoredFlow
 *
 * 编辑的对象是 AST（用户改的是源码）。如果图画 StoredFlow、编辑改 AST，
 * 两边就对不上：
 *
 *   - StoredFlow 里 `if` 已被拆成各节点的 `when`，图上画不出条件归属
 *   - StoredFlow 的节点 id（`setOutputText`）与 AST 的语句 id（`"5.0"`）
 *     是两套编号
 *
 * 所以图直接由 AST 生成：**一条语句 = 一张卡片**。节点 id 就是 AST 的
 * 语句路径，点它编辑时直接用这个 id 调 `/patch`。
 *
 * ## 新语法让图彻底扁平
 *
 * `if cond: stmt` **只带一条语句**，所以：
 *
 *   - 没有「一个 if 多个分支」的二维结构
 *   - 没有分支分组框
 *   - 条件挂在语句节点上（不是独立卡片）
 *   - **所有 `output.*` 赋值收拢成一个 output 节点**（与引擎一致：
 *     lower 阶段本来就只产出一个 output 节点）
 *
 * ## 节点类别（决定前端用哪个编辑器）
 *
 * | kind | 判断依据 | 前端编辑器 |
 * |---|---|---|
 * | `output` | 全部 `output.*` 赋值的汇总 | 逐字段编辑 |
 * | `prompt` | 右侧是 `prompt \`...\`` | 模板正文 |
 * | `llm` | 右侧是 `llm.*(...)` | profile |
 * | `call` | 右侧是其他注册函数 | 整条表达式 |
 * | `expr` | 右侧是算术/拼接/索引等 | 表达式 |
 * | `value` | 右侧是字面量/字段引用 | 值 |
 * | `fail` | `fail` 语句 | 模式 + 消息 |
 *
 * `helper` 定义不画（纯声明，不产生节点）。
 */

import { exprToSource } from "./emit.js";
import type { CondExpr, Expr, FlowFile, Stmt } from "./ast.js";
import { err, ok, type Result } from "neverthrow";
import { producerOf, stmtIO } from "./stmt-io.js";

/** 图节点（前端直接渲染）。 */
export interface AstNode {
  /** 语句路径，如 `"0"` / `"5.0"`。**就是 `/patch` 的 stmt 参数**。 */
  readonly id: string;
  /** 节点类别 —— 决定前端用哪个编辑器。 */
  readonly kind: "prompt" | "llm" | "call" | "expr" | "value" | "fail" | "output";
  /** 卡片标题：目标字段（`output.text` / `planning`）。 */
  readonly label: string;
  /** 副标题：右侧的简写。 */
  readonly detail: string;
  /** 该语句所属的 if 条件源码（`null` = 无条件）。 */
  readonly cond: string | null;
  /** 该节点可用的编辑操作名。 */
  readonly editable: readonly string[];
  /**
   * 可编辑的原始内容 —— 填进表单用。
   *
   * 前端打开编辑器**不需要额外请求**，也就没有「内容过期」问题。
   *
   *   prompt   { body }
   *   llm      { profile }
   *   fail     { mode, message }
   *   cond     { cond }
   *   其余     { expr }
   */
  readonly content: Record<string, string>;
  /**
   * **仅 output 汇总节点**：每个响应字段来自哪条语句。
   *
   * `output.text` 可能被多条语句赋值（不同分支），所以要列出全部来源，
   * 编辑时按 `stmt` 定位。
   */
  readonly fields?: readonly {
    readonly key: string;
    readonly stmt: string;
    readonly value: string;
    readonly cond: string | null;
  }[];
}

export interface AstGraph {
  readonly nodes: readonly AstNode[];
  /**
   * 所有 `if` 的条件（供前端画「条件分组」提示）。
   *
   * 新语法下每个 if 只管一条语句，所以这不是「分支列表」，
   * 只是「文件里有哪些条件」的索引。
   */
  readonly conds: readonly { readonly stmtId: string; readonly cond: string }[];
  /**
   * **数据依赖边**（`from` 的产出被 `to` 读取）。
   *
   * 与「执行顺序」是两回事：顺序是源码里的先后，依赖是字段的产销。
   * `planning → reply` 之间没有顺序边（中间隔着 prompt.feedback），
   * 但 `reply` 的输入确实引用了 `planning.branch` —— 那条线必须画出来，
   * 否则读者以为两段无关。
   */
  readonly deps: readonly {
    readonly from: string;
    readonly to: string;
    readonly fields: readonly string[];
  }[];
}

/** 字面量表达式 → 文本（表单初值用）。 */
function literalText(v: unknown): string {
  const e = v as { kind: string; value?: unknown };
  if (e?.kind === "string") return String(e.value ?? "");
  return e?.kind === "null" ? "" : String(e?.value ?? "");
}

/* ══════════════ 判断节点类别 ══════════════ */

function classify(v: Expr | { kind: string }): { kind: AstNode["kind"]; detail: string } {
  switch (v.kind) {
    case "template":
      return { kind: "prompt", detail: "prompt" };
    case "call": {
      const fn = (v as { fn: string }).fn;
      if (fn.startsWith("llm.")) return { kind: "llm", detail: fn };
      return { kind: "call", detail: `${fn}(…)` };
    }
    case "arith":
    case "concat":
    case "index":
    case "slice":
    case "attr":
      return { kind: "expr", detail: v.kind };
    case "string":
      return { kind: "value", detail: `"${String((v as { value: string }).value).slice(0, 20)}"` };
    case "number":
    case "bool":
      return { kind: "value", detail: String((v as { value: unknown }).value) };
    case "null":
      return { kind: "value", detail: "null" };
    case "field":
      return { kind: "value", detail: (v as { path: string }).path };
    case "array":
      return { kind: "value", detail: "[…]" };
    case "object":
      return { kind: "value", detail: "{…}" };
    default:
      return { kind: "value", detail: v.kind };
  }
}

/**
 * 该类别支持哪些编辑操作。
 *
 * **每个类别都有自己的编辑器**：
 *
 *   prompt  模板正文
 *   llm     profile
 *   cond    条件文本
 *   fail    模式 + 消息
 *   其余    整条右侧表达式
 *
 * 所有类别都支持 `removeStmt`。
 */
function editableOf(kind: AstNode["kind"]): string[] {
  const base = ["removeStmt"];
  switch (kind) {
    case "prompt":
      return ["setPromptBody", "setExpr", ...base];
    case "llm":
      return ["setLlmProfile", "setExpr", ...base];
    case "fail":
      return ["setFail", ...base];
    case "output":
      return ["setCond", ...base];
    default:
      return ["setExpr", ...base];
  }
}

/**
 * 有条件时把 `setCond` 插在 `removeStmt` **之前**。
 *
 * 顺序有意义：`removeStmt` 是破坏性操作，放最后符合「先改、后删」的
 * 操作习惯；前端按钮也按这个顺序排列。
 */
function withCond(ops: readonly string[], cond: string | null): string[] {
  if (cond === null) return [...ops];
  const i = ops.indexOf("removeStmt");
  return i < 0 ? [...ops, "setCond"] : [...ops.slice(0, i), "setCond", ...ops.slice(i)];
}

/* ══════════════ 遍历 ══════════════ */

/**
 * 生成图。
 *
 * `helper` 定义不输出（不产生节点）。
 */
export function astToGraph(file: FlowFile): Result<AstGraph, string> {
  const nodes: AstNode[] = [];
  const conds: { stmtId: string; cond: string }[] = [];
  /**
   * 所有 `output.*` 赋值 —— **不单独画卡片**，最后汇成一个 output 节点。
   *
   * 引擎侧（lower）本来就只产出一个 output 节点，把所有 `output.x`
   * 映射进它的 `from`。图若画成 N 张卡片，就与引擎结构不一致：
   * 读者会以为有多次「产出响应」的动作。
   */
  const outputFields: {
    key: string;
    stmt: string;
    value: string;
    cond: string | null;
  }[] = [];

  /**
   * 递归收集。
   *
   * @param prefix  路径前缀（`""` 或 `"5.0."`）
   * @param cond    外层 if 的条件源码（`null` = 无）
   */
  /** 扁平化的语句表（含 if 体内），依赖计算用。 */
  const flat: { id: string; stmt: Stmt }[] = [];

  /** 生成源码文本时遇到的错误（`exprToSource` 走 Result）。 */
  const errors: string[] = [];

  /** `exprToSource` 的便捷包装：失败时记错误并返回空串（继续收集其他错误）。 */
  const src = (e: Expr | CondExpr): string => {
    const r = exprToSource(e);
    if (r.isErr()) {
      errors.push(r.error);
      return "";
    }
    return r.value;
  };

  const walk = (list: readonly Stmt[], prefix: string, cond: string | null): void => {
    list.forEach((s, i) => {
      const id = `${prefix}${i}`;
      flat.push({ id, stmt: s });

      /*
       * **`if` 不画成独立卡片。**
       *
       * 条件不是「一个阶段」，而是**那条语句的附加属性** —— 图画成
       * `if` 卡片 → 语句卡片，读起来像「先过 if 再执行」，实际执行语义
       * 是「满足条件才执行这一条」。
       *
       * 所以条件直接挂在语句节点上（`cond` 字段），节点下方显示
       * 「当 xxx」，双击节点即可在同一个编辑器里改条件。
       *
       * 这带来一个路径上的变化：体内语句的 id 仍是 `<if 的 id>.0`
       * （与 patch 的 stmt 参数一致），所以 `setCond` 要作用在
       * **体内语句**上，而不是某个 if 节点。
       */
      if (s.kind === "if") {
        const condSrc = src(s.cond);
        conds.push({ stmtId: id, cond: condSrc });
        walk([s.body], `${id}.`, condSrc);
        return;
      }

      if (s.kind === "assign") {
        /*
         * **`output.*` 赋值不画成独立卡片** —— 收进最后的 output 汇总节点。
         *
         * 一条赋值可能被多条语句写（不同分支写同一个响应字段），
         * 所以这里按「字段 → 来源语句」全部记下来。
         */
        const outTargets = s.targets.filter((t) => t.path.startsWith("output."));
        if (outTargets.length === s.targets.length) {
          const valueSrc = src(s.value);
          for (const t of outTargets) {
            outputFields.push({
              key: t.path.slice("output.".length),
              stmt: id,
              value: valueSrc,
              cond,
            });
          }
          return;
        }

        const label = s.targets.map((t) => t.path).join(", ");
        const c = classify(s.value);

        let content: Record<string, string>;
        if (c.kind === "prompt") {
          content = { body: (s.value as { body: string }).body };
        } else if (c.kind === "llm") {
          const arg = (s.value as { args: readonly { name: string; value: unknown }[] }).args.find(
            (a) => a.name === "profile",
          );
          content = { profile: arg ? literalText(arg.value) : "" };
        } else {
          content = { expr: src(s.value) };
        }

        nodes.push({
          id,
          kind: c.kind,
          label,
          detail: c.detail,
          cond,
          /*
           * 有条件 → 多一个「改条件」操作。条件作用在**这条语句**上，
           * 所以编辑器是同一个面板里的一个字段，不需要另开 if 节点。
           */
          editable: withCond(editableOf(c.kind), cond),
          content,
        });
        return;
      }

      if (s.kind === "fail") {
        nodes.push({
          id,
          kind: "fail",
          label: "fail",
          detail: `${s.mode}: ${s.message}`,
          cond,
          editable: withCond(editableOf("fail"), cond),
          content: { mode: s.mode, message: s.message },
        });
      }

      /* helper 不画 */
    });
  };

  walk(file.stmts, "", null);

  /*
   * **output 汇总节点**：与 lower 产出的那一个 output 节点一一对应。
   *
   * 没有 `output.*` 赋值时不生成（避免空节点）。
   */
  if (outputFields.length > 0) {
    const keys = [...new Set(outputFields.map((f) => f.key))];
    nodes.push({
      id: "__output__",
      kind: "output",
      label: keys.map((k) => `output.${k}`).join(" · "),
      detail: `${keys.length} 个响应字段 / ${outputFields.length} 条赋值`,
      cond: null,
      editable: ["setExpr"],
      content: {},
      fields: outputFields,
    });
  }

  /*
   * ── 数据依赖边 ──
   *
   * 与「执行顺序」分开算。顺序边由前端按节点数组顺序连；依赖边来自
   * 「谁写了 X、谁又读了 X」。
   *
   * `output.*` 的写入者被收进 output 汇总节点，所以来源 id 要映射成
   * `__output__`，否则边会指向一个不存在的节点。
   */
  const writers = new Map<string, string[]>();
  for (const { id, stmt } of flat) {
    /*
     * `stmtIO` 返回 Result —— 遇到没处理过的 AST 节点会给出错误。
     * 运行期**不抛**：把错误交给调用方（路由转成 400 / 编辑器显示）。
     */
    const io = stmtIO(stmt);
    if (io.isErr()) {
      return err(`无法计算字段依赖（语句 #${id}）：${io.error}`);
    }
    for (const w of io.value.writes) {
      const nodeId = w.startsWith("output.") ? "__output__" : id;
      const list = writers.get(w) ?? [];
      if (!list.includes(nodeId)) list.push(nodeId);
      writers.set(w, list);
    }
  }

  /** `(from, to) → 触发的字段集合`。多个字段走同一条边时合并成一条。 */
  const depMap = new Map<string, { from: string; to: string; fields: string[] }>();

  for (const { id: stmtId, stmt } of flat) {
    const io = stmtIO(stmt);
    if (io.isErr()) {
      return err(`无法计算字段依赖（语句 #${stmtId}）：${io.error}`);
    }
    const reads = io.value.reads;
    /* 语句自身的节点 id（output 赋值归到汇总节点） */
    const toId = stmt.kind === "assign" && stmt.targets.every((t) => t.path.startsWith("output."))
      ? "__output__"
      : stmtId;

    for (const f of reads) {
      const prod = producerOf(f, writers);
      if (!prod || prod === toId) continue;

      const key = `${prod}->${toId}`;
      const hit = depMap.get(key);
      if (hit) {
        if (!hit.fields.includes(f)) hit.fields.push(f);
      } else {
        depMap.set(key, { from: prod, to: toId, fields: [f] });
      }
    }
  }

  /*
   * 生成源码文本时如果有不可表达的片段（比如模板正文同时含两种引号），
   * 整份图都不该返回 —— 节点上显示的会是空字符串，用户点开编辑框
   * 看不到真实内容。
   */
  if (errors.length > 0) return err(errors.join("；"));

  return ok({ nodes, conds, deps: [...depMap.values()] });
}