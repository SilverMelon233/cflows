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
import type { InvariantError } from "@silvermelon233/cflows-schema";
import { producerOf, stmtIO } from "./stmt-io.js";

/** 图节点（前端直接渲染）。 */
/**
 * 节点的**可编辑内容**（结构化，填表单用）。
 *
 * 前端打开编辑器不需要额外请求 —— 这里给的东西足以渲染出完整的表单。
 * 每个字段对应 `.flow` 里这条语句的一个语法位置，一一对应。
 */
export interface AstNodeContent {
  /* ── 所有赋值类共有 ── */

  /**
   * **左侧目标**（可改）。
   *
   *   `output.text`  写响应字段
   *   `planning`     写局部变量
   *
   * 多目标解包（`a, b = f(x)`）时是数组，用 `, ` 连接。
   */
  readonly target?: string;

  /** 左侧目标是不是响应字段（`output.*`）—— 前端据此分组展示。 */
  readonly targetIsOutput?: boolean;

  /** 右侧表达式源码（assign / expr / value 类）。 */
  readonly expr?: string;

  /* ── prompt ── */

  /** prompt 正文（只读，来自 `prompts/*.prompt`）。 */
  readonly body?: string;
  /**
   * 正文来自哪个文件（`prompts/xxx.prompt`）。
   *
   * 空串表示正文是内联的 —— 新规则下不该出现（装配层会拒绝）。
   */
  readonly promptPath?: string;
  /** 页面里所有可选的 prompt 文件（供「选择使用哪个文件」）。 */
  readonly promptFiles?: readonly string[];
  /**
   * 正文切成片段后的结果（含类型与语义分类）。
   *
   * 前端据此把 `${...}` 渲染成标签 —— 文本照常可读，hover 能看到类型。
   * 与 `body` 二选一：要精确文本用 `body`，要带标注用这个。
   */
  readonly segments?: readonly import("./prompt-segments.js").PromptSegment[];

  /* ── llm ── */

  /** `text` 或 `object`。 */
  readonly mode?: "text" | "object";
  /** 模型档位。 */
  readonly profile?: string;
  /** 直接指定模型（覆盖 profile 的默认模型）。 */
  readonly model?: string;
  /** 主模型失败后的备用模型。 */
  readonly fallbackModel?: string;
  /** 最多尝试几次。 */
  readonly maxAttempts?: string;
  /** 每次重试前的等待（毫秒），逗号分隔。 */
  readonly backoffMs?: string;
  /**
   * `llm.object` 的 `returns={...}` —— **类型语法**源码。
   *
   * 例如 `{ tags: [str], type: enum("a", "b") }`。
   */
  readonly returns?: string;
  /** 可选的模型档位（供下拉）。 */
  readonly profiles?: readonly string[];

  /* ── fail ── */

  readonly failMode?: "critical" | "retryable";
  readonly message?: string;

  /* ── 条件（所有语句共有） ── */

  /** `if` 条件源码；无条件是空串。 */
  readonly cond?: string;
}

export interface AstNode {
  /** 语句路径，如 `"0"` / `"5.0"`。**就是 `/patch` 的 stmt 参数**。 */
  readonly id: string;
  /** 节点类别 —— 决定前端用哪个编辑器。 */
  /**
   * 节点类别。
   *
   *   prompt / llm / call / expr / value / fail   语句节点（一条 AST 语句）
   *   assign                                      `output.x = ...` 也是赋值
   *   input   虚拟节点：所有 `input.*` 的来源（不对应任何语句）
   *   output  虚拟节点：所有 `output.*` 的汇聚点（不对应任何语句）
   *
   * `input` / `output` **不是语句** —— 它们是隐式端点，节点 id 固定为
   * `__input__` / `__output__`，双击只显示汇总信息，不能编辑。
   */
  readonly kind:
    | "prompt"
    | "llm"
    | "call"
    | "expr"
    | "value"
    | "fail"
    | "assign"
    | "input"
    | "output";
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
  readonly content: AstNodeContent;
  /**
   * **仅 input / output 虚拟节点**：字段清单。
   *
   *   input   `[{ key: "input.text", stmt: null }]` —— 谁读了它由依赖边表达
   *   output  `[{ key: "output.text", stmt: "6" }]` —— 每个响应字段由哪条赋值产出
   *
   * 同一个 `output.x` 可能被多条语句写（不同分支），所以 stmt 可能重复。
   */
  /**
   * 虚拟端点（input / output）展示的字段清单。
   *
   * 端点**只描述契约**，与「有多少节点连到它」无关 —— 那是边的信息，
   * 由 `deps` 承载。所以这里只给字段名 + 类型，不列「来源语句」。
   */
  readonly fields?: readonly {
    /** 完整路径（input 端点带 `input.` 前缀，output 端点是裸响应键）。 */
    readonly key: string;
    /** 类型文本（`str` / `array<str>` / `{ a: int }` …），推不出时为空串。 */
    readonly type: string;
    /** 示例值文本（`"601674"` / `0` / `[]` / `null`）。 */
    readonly sample: string;
    /** 缩进层级：0 = 顶层字段，1+ = object / array 展开出来的子字段。 */
    readonly depth: number;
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

/**
 * assign 节点卡片上的**副标题**：右值是什么。
 *
 *   `""`                 → `"\"\""`（空串字面量）
 *   `prompt.feedback`    → `prompt.feedback`
 *   `llm.text(…)`        → `llm.text(…)`
 *   `text.splitMessages(…)` → `text.splitMessages(…)`
 *   `a + 1`              → `a + 1`（算术/拼接用 kind 名）
 *
 * 目的：让「赋值给谁」在标题上、「赋的是什么」在副标题上，一眼看全。
 */
function assignDetail(c: { kind: AstNode["kind"]; detail: string }): string {
  return c.detail;
}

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
 *   prompt  只读（正文在 prompts/*.prompt 文件里，不在 .flow）
 *   llm     profile
 *   cond    条件文本
 *   fail    模式 + 消息
 *   其余    整条右侧表达式
 *
 * 所有类别都支持 `removeStmt`。
 */
/**
 * 一条**赋值语句**的编辑项。
 *
 * 基础是「改左值 + 改右侧表达式」，再按右值补：
 *
 *   右值是 llm 调用   → + `setLlm`（模式 / 模型 / 重试 / 输出结构）
 *   右值是 prompt 文件 → 无额外项（换文件走 `content.promptFiles`，
 *                        改正文走「打开文件」—— 正文不在 `.flow` 里）
 *
 * 早先这里按 `kind` 判断（`prompt` / `llm` 各一个分支），现在所有赋值
 * 都是 `assign`，只能看**右值**。
 */
function editableForAssign(
  c: { kind: AstNode["kind"] },
  value: Expr | { kind: string },
): string[] {
  const base = ["setTarget", "setExpr", "removeStmt"];
  /* llm 调用多一套参数编辑 */
  if (c.kind === "llm") return ["setTarget", "setLlm", "removeStmt"];
  /*
   * `x = prompt.y` —— 只读引用，没有额外编辑项。
   * 换文件靠下拉（`content.promptFiles`），正文去文件里改。
   */
  if (value.kind === "field" && (value as { path?: string }).path?.startsWith("prompt.")) {
    return base;
  }
  return base;
}

function editableOf(kind: AstNode["kind"]): string[] {
  const base = ["removeStmt"];
  switch (kind) {
    /*
     * prompt 节点**正文不可在 .flow 里改** —— 它来自 `prompts/*.prompt`
     * 文件。所以这里不给任何正文编辑操作：改提示词去编辑那个文件。
     *
     * 仍允许删语句（删掉「读取该 prompt」的赋值），但改正文必须走文件。
     */
    case "prompt":
      /* 左值可改；正文在文件里（靠 `promptFiles` 换文件、`onopenfile` 编辑） */
      return ["setTarget", ...base];
    case "llm":
      /* 左值 + 全套模型/重试/输出结构参数 */
      return ["setTarget", "setLlm", ...base];
    case "fail":
      return ["setFail", ...base];
    /* `output.x = ...` 是普通赋值 —— 左值和右侧表达式都能改 */
    case "assign":
      return ["setTarget", "setExpr", ...base];
    /* 虚拟端点：不对应任何语句，不能编辑 */
    case "input":
    case "output":
      return [];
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
export function astToGraph(
  file: FlowFile,
  /**
   * 字段 → 类型的查找器（可选）。
   *
   * 有它时，input / output 虚拟端点会展示每个字段的**类型**；
   * 没有就只展示字段名。类型来自场景契约（`checkFlow` 推导后由调用方传入）。
   */
  typeOf?: (path: string) => string | null,
  /**
   * 把某个字段的类型展开成**按行**的 gron 风格清单（可选）。
   *
   * 有它时端点会展示「路径 / 类型 / 示例值」三列；没有就退化成
   * 「只有字段名」。
   */
  linesOf?: (path: string) => readonly {
    readonly path: string;
    readonly type: string;
    readonly sample: string;
    readonly depth: number;
  }[] | null,
  /**
   * 编辑器需要的**包级信息**（可选）。
   *
   * 这些是「整个 flow 共享、不随语句变化」的东西：
   *
   *   promptFiles  包内所有 `prompts/*.prompt` —— 供「选择使用哪个文件」
   *   profiles     可选的模型档位 —— 供 profile 下拉
   *   promptPath   某段正文来自哪个文件 —— 供「去文件里改」
   *
   * 没有它时这些字段为空，编辑器会退化成纯文本输入。
   */
  ctx?: {
    readonly promptFiles?: readonly string[];
    readonly profiles?: readonly string[];
    readonly promptPathOf?: (body: string) => string | null;
    /** 把正文切成带类型标注的片段（前端渲染标签用）。 */
    readonly segmentsOf?: (body: string) => readonly import("./prompt-segments.js").PromptSegment[];
  },
): Result<AstGraph, InvariantError> {
  /** 包内全部 prompt 文件（供「选择使用哪个文件」）。 */
  const allPromptFiles = (): readonly string[] => ctx?.promptFiles ?? [];
  /** 这段正文来自哪个文件；找不到返回空串。 */
  const promptFileOf = (body: string): string => ctx?.promptPathOf?.(body) ?? "";
  /** 可选模型档位。 */
  const profileNames: readonly string[] = ctx?.profiles ?? [];

/**
 * `prompt.xxx` → `prompts/xxx.prompt`。
 *
 * 装配器把 `prompts/<stem>.prompt` 挂成 `prompt.<stem>`，所以反查就是
 * 加前缀 + 后缀。找不到（不在 `promptFiles` 里）时仍然给出**推测路径** ——
 * 编辑器至少能提示「应该放在哪」，而不是让人对着空下拉发呆。
 */
  const promptPathForRef = (ref: string): string =>
    `prompts/${ref.slice("prompt.".length)}.prompt`;
  const nodes: AstNode[] = [];
  const conds: { stmtId: string; cond: string }[] = [];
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
         * **`output.x = ...` 就是一个普通赋值节点**（`kind: "assign"`）。
         *
         * 不再把它收进「output 汇总卡片」—— 那样读者看不到「哪条赋值
         * 产出哪个响应字段」，也看不到它自己的条件。现在它和别的赋值一样
         * 是一张卡片，另有一条边连到虚拟的 output 节点。
         */
        const label = s.targets.map((t) => t.path).join(", ");
        const c = classify(s.value);

        /*
         * **每条 `a = b` 都是 assign 语句。**
         *
         * 早先按**右值形状**分类：右值是模板 → `prompt`、是 llm 调用 →
         * `llm`、是字段引用 → `value`。那是错的：
         *
         *   · 一条赋值语句的**种类**由语法决定，与右值无关 ——
         *     `feedback = prompt.feedback` 和 `x = 1` 是同一类语句
         *   · `value` 这个分类把「字面量」和「字段引用」混在一起，
         *     读者分不清；而 `feedback = prompt.feedback` 显示成 VALUE
         *     更是莫名其妙
         *
         * 右值是什么记在 `detail` 里（`prompt.feedback` / `llm.text(…)`），
         * 图上照样看得出它调了什么。
         */
        const kind = "assign";
        const isOutputAssign = s.targets.some((t) => t.path.startsWith("output."));

        const targetText = label;
        const targetIsOutput = s.targets.some((t) => t.path.startsWith("output."));

        /*
         * 每种节点把**它自己的全部可编辑参数**填进 content。
         *
         * 这里的字段与 `.flow` 语法一一对应 —— 编辑器里能改的，就是
         * 语言支持的；反之亦然。少填一个，编辑器就少一个入口。
         */
        let content: AstNodeContent;
        if (c.kind === "prompt") {
          const tpl = s.value as { body: string };
          const file = promptFileOf(tpl.body);
          content = {
            target: targetText,
            targetIsOutput,
            body: tpl.body,
            promptPath: file,
            promptFiles: allPromptFiles(),
            ...(ctx?.segmentsOf ? { segments: ctx.segmentsOf(tpl.body) } : {}),
          };
        } else if (c.kind === "llm") {
          const call = s.value as { fn: string; args: readonly { name: string; value: unknown }[] };
          const argText = (name: string): string => {
            const a = call.args.find((x) => x.name === name);
            return a ? literalText(a.value) : "";
          };
          const numArg = (name: string): string => {
            const a = call.args.find((x) => x.name === name);
            return a && typeof (a.value as { value?: unknown }).value === "number"
              ? String((a.value as { value: number }).value)
              : "";
          };
          const arrArg = (name: string): string => {
            const a = call.args.find((x) => x.name === name);
            const items = (a?.value as { items?: { value?: number }[] } | undefined)?.items;
            return items ? items.map((i) => String(i.value ?? "")).join(", ") : "";
          };
          const ret = call.args.find((x) => x.name === "returns");
          content = {
            target: targetText,
            targetIsOutput,
            mode: call.fn === "llm.object" ? "object" : "text",
            profile: argText("profile"),
            model: argText("model"),
            fallbackModel: argText("fallbackModel"),
            maxAttempts: numArg("maxAttempts"),
            backoffMs: arrArg("backoffMs"),
            ...(ret ? { returns: src(ret.value as Expr) } : {}),
            profiles: [...profileNames],
          };
        } else if (c.kind === "fail") {
          /* fail 不走这里（下面单独处理），保底 */
          content = { expr: src(s.value) };
        } else if (s.value.kind === "field" && s.value.path.startsWith("prompt.")) {
          /*
           * **`x = prompt.y` —— 读一个 prompt 文件。**
           *
           * 它本质是「用哪个提示词」，与内联模板等价，所以也给
           * `promptFiles` / `promptPath`：编辑器可以下拉换文件，
           * 而不是让用户手打 `prompt.xxx`。
           *
           * `body` 留空 —— 正文在文件里，由前端「打开文件」去改。
           */
          content = {
            target: targetText,
            targetIsOutput,
            expr: src(s.value),
            promptPath: promptPathForRef(s.value.path),
            promptFiles: allPromptFiles(),
          };
        } else {
          content = { target: targetText, targetIsOutput, expr: src(s.value) };
        }

        nodes.push({
          id,
          kind,
          label,
          detail: assignDetail(c),
          cond,
          /*
           * 有条件 → 多一个「改条件」操作。条件作用在**这条语句**上，
           * 所以编辑器是同一个面板里的一个字段，不需要另开 if 节点。
           */
          editable: withCond(editableForAssign(c, s.value), cond),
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
          content: { failMode: s.mode, message: s.message, cond: cond ?? "" },
        });
      }

      /* helper 不画 */
    });
  };

  walk(file.stmts, "", null);

  /*
   * ── 两个**虚拟端点节点**：input / output ──
   *
   * 它们是 flow 的**隐式抽象端点**：`.flow` 里直接读写，没有对应的
   * 语句。但在图上必须画出来 —— 否则「这个节点从哪拿的数据」「这个
   * 字段最后去哪」都看不出来。
   *
   *   input   所有 `input.*` 的来源。谁读了什么，由依赖边表达。
   *   output  所有 `output.*` 的汇聚点。哪条赋值写了哪个字段，同样靠边。
   */

  /* 收集 `output.*` 的写入（按字段 → 来源语句） */
  const outputFields: { key: string }[] = [];
  for (const { stmt } of flat) {
    if (stmt.kind !== "assign") continue;
    for (const t of stmt.targets) {
      if (!t.path.startsWith("output.")) continue;
      outputFields.push({ key: t.path });
    }
  }

  const inputFields: { key: string }[] = [];

  /* ── 数据依赖边 ──
   *
   * 与「执行顺序」无关：依赖来自「谁写了 X、谁又读了 X」。
   */
  const writers = new Map<string, string[]>();
  for (const { id, stmt } of flat) {
    const io = stmtIO(stmt);
    if (io.isErr()) {
      return err(`无法计算字段依赖（语句 #${id}）：${io.error}`);
    }
    for (const w of io.value.writes) {
      const list = writers.get(w) ?? [];
      if (!list.includes(id)) list.push(id);
      writers.set(w, list);
    }
  }

  /** `(from, to) → 触发的字段集合`。多个字段走同一条边时合并成一条。 */
  const depMap = new Map<string, { from: string; to: string; fields: string[] }>();

  const addDep = (from: string, to: string, field: string): void => {
    if (from === to) return;
    const key = `${from}->${to}`;
    const hit = depMap.get(key);
    if (hit) {
      if (!hit.fields.includes(field)) hit.fields.push(field);
    } else {
      depMap.set(key, { from, to, fields: [field] });
    }
  };

  const inputKeys = new Set<string>();

  
/** 字段类型 → 展示文本（调用方格式化好，这里只做兜底）。 */
  const typeText = (path: string): string => typeOf?.(path) ?? "";

  /**
   * 一个字段 → 若干展示行。
   *
   * 优先用调用方给的 `linesOf`（它能拿完整类型并展开 object / array）；
   * 没有就退化成「一行，只有名字 + 类型」。
   */
  const fieldRows = (
    path: string,
    label: string,
  ): { key: string; type: string; sample: string; depth: number }[] => {
    const lines = linesOf?.(path);
    if (lines && lines.length > 0) return lines.map((l) => ({ ...l, key: l.path }));
    return [{ key: label, type: typeText(path), sample: "", depth: 0 }];
  };

  for (const { id: stmtId, stmt } of flat) {
    const io = stmtIO(stmt);
    if (io.isErr()) {
      return err(`无法计算字段依赖（语句 #${stmtId}）：${io.error}`);
    }

    for (const f of io.value.reads) {
      /*
       * `input.*` 没有生产者语句 —— 它的来源是**虚拟的 input 节点**。
       */
      if (f === "input" || f.startsWith("input.")) {
        inputKeys.add(f);
        addDep("__input__", stmtId, f);
        continue;
      }
      const prod = producerOf(f, writers);
      if (prod) addDep(prod, stmtId, f);
    }

    /* 写 `output.*` 的语句 → output 虚拟节点 */
    for (const w of io.value.writes) {
      if (w.startsWith("output.")) addDep(stmtId, "__output__", w);
    }
  }

  /*
   * 两个虚拟节点只在**被用到**时生成：
   * 没有 `input.*` 读取就不画 input，没有 `output.*` 写入就不画 output。
   */
  /*
   * 两个虚拟端点**只描述契约**：有哪些字段、各是什么类型。
   *
   * 「有多少节点连到它」是边的信息（`deps`），不在这里重复 —— 早先塞了
   * 「/ N 条赋值」和每个字段的来源语句 id（`#7.0` 那种），既啰嗦又没意义：
   * `#7.0` 是内部语句路径（第 7 条语句的 if 体内第 0 条），用户看不懂。
   */
  if (inputKeys.size > 0) {
    const keys = [...inputKeys].sort();
    nodes.push({
      id: "__input__",
      kind: "input",
      label: "input",
      detail: `${keys.length} 个入参`,
      cond: null,
      editable: [],
      content: {},
      fields: keys.flatMap((k) => fieldRows(k, k)),
    });
  }

  if (outputFields.length > 0) {
    /*
     * 按**契约顺序**列响应字段，而不是按「谁先写它」的语句顺序 ——
     * 契约才是权威顺序。契约里没有的（写错了字段名）排在后面。
     */
    const keys = [...new Set(outputFields.map((f) => f.key))];
    nodes.push({
      id: "__output__",
      kind: "output",
      label: "output",
      detail: `${keys.length} 个响应字段`,
      cond: null,
      editable: [],
      content: {},
      fields: keys.flatMap((k) => fieldRows(k, k.replace(/^output\./, ""))),
    });
  }

  return ok({ nodes, conds, deps: [...depMap.values()] });
}