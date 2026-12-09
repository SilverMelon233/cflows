import { z } from "zod";
import { FieldTypeSchema, type FieldType } from "./field-type.js";
import { CondSchema } from "./cond.js";

/**
 * 赋值的右侧：字段引用 或 YAML 字面量。
 *
 * ## 为什么两者都用字符串就够（除字面量外）
 *
 * `to` 的 value 有两种形态：
 *
 *   `"genPlanning.blocked"`   字段引用（带点，或命中已声明的字段名）
 *   `[]` / `""` / `0` / `false` / `null` / `{...}`   YAML 字面量
 *
 * 歧义只在「不带点的字符串」：它可能是字段名，也可能是字面量字符串。
 * 用 `{ value: ... }` 包一层最明确 —— 但那样写 YAML 很啰嗦。
 *
 * 所以规则是：**非字符串一律当字面量；字符串一律当字段引用**。
 * 要给字符串字面量就用 `{ literal: "..." }` 显式包装。
 *
 * 这个取舍的理由：字段引用远比字符串字面量常用，且字符串字面量的
 * 语义（是字段还是值）靠人猜最容易错。
 */
export type AssignValue =
  | string
  | number
  | boolean
  | null
  | readonly unknown[]
  | { readonly [k: string]: unknown }
  | { readonly literal: unknown };

/**
 * 任意 JSON 值（递归）。
 *
 * 与 `CondSchema` / `FieldTypeSchema` 一样，**由调用方决定是否挂 refId**：
 * 调过 `extendZodWithOpenApi(z)` 时这里是 `$ref: JsonValue`，没调时就是
 * 纯递归 schema（不影响 cflows 自身，只影响 OpenAPI 文档生成）。
 */
const JsonValueSchema: z.ZodType<unknown> = (() => {
  const base: z.ZodType<unknown> = z.lazy(() =>
    z.union([
      z.string(),
      z.number(),
      z.boolean(),
      z.null(),
      z.array(base),
      z.record(z.string(), base),
    ]),
  ) as z.ZodType<unknown>;
  const withOpenapi = base as unknown as { openapi?: (id: string) => z.ZodType<unknown> };
  return typeof withOpenapi.openapi === "function" ? withOpenapi.openapi("JsonValue") : base;
})();


const BaseNode = {
  /** 节点 id，必须 camelCase（它会成为输出字段的前缀）。 */
  id: z
    .string()
    .min(1)
    .regex(/^[a-z][A-Za-z0-9]*$/, "节点 id 必须是 camelCase（小写字母开头，不含下划线）"),
  label: z.string().nullish(),
  when: CondSchema.nullish(),
  /**
   * 纯依赖字段：节点必须**等它们产出**，但不读值、不参与类型校验。
   *
   * 与 `from` 的区别：
   *   from  要值（函数参数 / llm 的 system、user），类型必须匹配
   *   deps  只要「在场」（`when` 判定、`{{#if x}}` 的真假、探针排序）
   *
   * 以前这类依赖混在 `inputSchema` 里，用一个假的类型占位表达 ——
   * 那既无法区分「要值」和「只要在场」，也污染了类型校验。
   */
  deps: z.array(z.string()).nullish(),
};

/**
 * 每类节点**允许**声明哪些 schema 字段。
 *
 * | 节点     | 输入从哪来                     | outputSchema |
 * |----------|--------------------------------|--------------|
 * | request  | `from` + 场景契约              | ❌           |
 * | function | `from`（函数参数）+ `when`     | ❌           |
 * | prompt   | **模板静态解析**               | ❌           |
 * | llm      | `from`（system/user）          | ✅（仅 object） |
 * | output   | `from` + 场景契约              | ❌           |
 * | fail     | `when` + `detailFrom`          | ❌           |
 *
 * 原则：**能自动推导的一律禁止手写**。同一事实写两遍，改一处忘另一处
 * 就是静默错位（这是本项目踩过多次的坑）。
 *
 * **`inputSchema` 已整体取消。** 以前 prompt 要手写 `{字段: 完整 FieldType}`，
 * function 要手写「额外依赖」列表，两者都和 `from` / 模板重复。现在：
 *
 *   - 字段的**类型**只有一个来源 —— 生产者（`compileFlow` 的字段表）
 *   - 字段的**依赖**只有一个来源 —— `from` 的 value、模板里的变量、`when`
 *
 * 于是「改字段类型要同步改所有消费者声明」这类问题从根上消失了。
 *
 * 只剩一处必须手写：
 *   - llm 的输出 —— object 模式的字段结构就是模型看到的工具定义
 */
import { NodeKind, NodeKindSchema } from "./node-kind.js";
export { NodeKind, NodeKindSchema, type NodeKind as NodeKindType } from "./node-kind.js";

/** 单个 kind 的字面量 schema（给 discriminatedUnion 用）。 */
const only = <K extends NodeKind>(k: K) => z.literal(k);

export const StoredNodeSchema = z.discriminatedUnion("kind", [
  /* ── request：from 的 key 是 world 字段，类型从场景 input 契约推导 ── */
  z.object({
    kind: only("request"),
    ...BaseNode,
    /** `{ world 字段: body 路径 }` */
    from: z.record(z.string(), z.string()),
  }),

  /* ── function：入参出参都来自 defineFunction 注册的定义 ── */
  z.object({
    kind: only("function"),
    ...BaseNode,
    fn: z.string().min(1),
    /** 函数参数 ← world 字段。`{ 参数名: 字段名 }` */
    from: z.record(z.string(), z.string()).default({}),
    /**
     * 额外把某个输出写到别的字段（可选）。
     *
     * 默认输出是 `<节点id>.<函数输出键>`，每个节点独占自己的命名空间。
     * 多个节点按 `when` 互斥地写同一字段时才需要：
     *
     *     to:
     *       text: prompt.planningSystem
     */
    to: z.record(z.string(), z.string()).nullish(),
  }),

  /* ── prompt：输入从模板静态解析，输出恒为一段文本 ── */
  z.object({
    kind: only("prompt"),
    ...BaseNode,
    template: z.string(),
    /**
     * 额外输出目标。默认写 `<节点id>.text`。
     *
     * 多个 prompt 节点按 businessType 互斥地写同一个 `prompt.planningSystem`
     * 时用这个：
     *
     *     to:
     *       text: prompt.planningSystem
     */
    to: z.record(z.string(), z.string()).nullish(),
  }),

  /* ── llm：system / user 必须来自字段，输出结构由 outputSchema 定义 ── */
  z.object({
    kind: only("llm"),
    ...BaseNode,
    mode: z.enum(["text", "object"]),
    /**
     * system / user 提示词**各自来自一个字段**。
     *
     * 不允许在这里内联文本或拼接多段 —— 拼装是 prompt 节点的职责：
     * 一个前置 prompt 节点把模板渲染成字符串写进某字段，这里只引用它。
     *
     *     from:
     *       system_prompt: promptReply.system   # 可选
     *       user_prompt: promptReply.text       # 必填
     *
     * 这么做的原因：提示词的组装逻辑（条件段、省略空段、注入 facts）
     * 全部集中在 prompt 节点里，llm 只负责调用。混在一起会让
     * 「同一段提示词」有两个产生路径，trace 里也看不出到底是哪来的。
     */
    from: z.object({
      system_prompt: z.string().nullish(),
      user_prompt: z.string(),
    }),
    /**
     * object 模式的输出字段定义 —— 模型看到的工具参数。
     *
     * 这是**唯一**需要手写输出结构的地方：它是提示词的一部分，
     * 不是能从别处推导出来的元信息。
     */
    outputSchema: z.record(z.string(), FieldTypeSchema).nullish(),

    /**
     * 调模型的所有可调参数 —— **全部可在 YAML / 编辑器里配置**。
     *
     * ## 为什么这些必须是节点级配置
     *
     * 不同节点的失败模式差别很大：
     *
     *   判定节点（object 模式）  输出可能截断 → 需要更多次重试
     *   生成节点（text 模式）    只是写话术   → 重试 2 次足够
     *   关键节点                不能容忍失败 → 主备模型 + 更长退避
     *
     * 写死在 `MODEL_PROFILES` 里就只能全局一致，改一个场景要改代码发版。
     * 现在每个节点自己声明，profile 只作为**默认值的来源**。
     *
     * ## 字段
     *
     * | 字段 | 含义 | 不填时 |
     * |---|---|---|
     * | `profile` | 档位名（从 MODEL_PROFILES 取默认值） | **必填** |
     * | `model` | 主模型，覆盖 profile 里的 model | 用 profile 的 |
     * | `fallbackModel` | 备用模型（主模型 429/400 时切它） | 用 profile 的 |
     * | `maxAttempts` | 总尝试次数（含第一次） | 用 profile 的 |
     * | `backoffMs` | 第 n 次重试前等多久（数组，最后一项复用） | 用 profile 的 |
     */
    slots: z.object({
      profile: z.string(),
      /** 主模型。不填时用 profile 里的。 */
      model: z.string().nullish(),
      /** 备用模型：主模型返回 429 / 400 时切到它。 */
      fallbackModel: z.string().nullish(),
      /** 总尝试次数，含第一次。 */
      maxAttempts: z.number().int().min(1).max(10).nullish(),
      /** 每次重试前的等待毫秒数，逐次取用，最后一项复用。 */
      backoffMs: z.array(z.number().int().min(0)).nullish(),
    }),
    /** 额外输出目标。text 模式默认写 `<节点id>.text`。 */
    to: z.record(z.string(), z.string()).nullish(),
  }),

  /* ── output：from 的 key 是响应键，类型从场景 output 契约推导 ── */
  z.object({
    kind: only("output"),
    ...BaseNode,
    /** `{ 响应键: world 字段 }` */
    from: z.record(z.string(), z.string()),
  }),

  /*
   * ── assign：把字段或字面量赋给任意字段 ──
   *
   * ## 为什么需要
   *
   * 有些字段由**带 `when` 的节点**产出，条件不满足时该字段就没有值。
   * 补一个互补分支的「兜底赋值」是最直接的办法：
   *
   *     - kind: assign
   *       id: memoryFallback
   *       when: { op: not_in, field: genPlanning.type, values: [学情学需类, 异议类, 信息咨询类] }
   *       to: { memories: [] }
   *
   * 以前这类「产出一个固定空值」只能注册一个专形状的函数
   * （如 `value.emptyArray` 只产出 `array<string>`），换个字段就得再注册一个。
   * assign 把「形状」交还给目标字段自己的类型：`[]` 能不能赋给
   * `array<{runId,abstract}>` 是编译期的类型问题，不是这一行的问题。
   *
   * ## 目标可以写 `output.*`
   *
   * `output.*` 不再是 output 节点的专属。谁写都行 —— 只要满足
   * 「互斥 + 不遗漏」（z3 证明）。这让「某个响应字段在某个分支恒为空」
   * 可以直接用 assign 表达，而不是硬塞一个 output。
   */
  z.object({
    kind: only("assign"),
    ...BaseNode,
    /**
     * `{ 目标字段: 值 }`。
     *
     * ## `assign` 与 `to` 的分工
     *
     *   `to`      **转发**：节点自己算出来的输出，改写到别的字段名
     *   `assign`  **赋值**：不产出新值，只把已有值 / 常量搬到另一个字段
     *
     * 两者不复用同一个键，因为语义方向不同 —— `to` 的 key 是「本节点的
     * 输出键」，`assign` 的 key 是「要写的目标字段」。混在一起会让
     * 「这个 key 是输出名还是目标名」变得要猜。
     *
     * ## 目标字段必须**已有类型**
     *
     * assign 不声明类型。目标字段的类型必须由别处定义：
     *
     *   - 另一个节点的输出（`memories` ← `fetchMemory` 声明了它的形状）
     *   - 场景响应契约（`output.text`）
     *
     * 写一个谁都没定义过的字段是错误 —— 那等于让 assign 偷偷声明类型，
     * 而类型来源就分散到两处了。
     *
     * 值是字段引用（字符串）或 YAML 字面量（数组 / 对象 / 数字 / 布尔 / null）。
     * 字符串要给字面量时用 `{ literal: "..." }`。
     */
    assign: z.record(z.string(), z.union([JsonValueSchema, z.object({ literal: JsonValueSchema })])),

    /**
     * **表达式赋值**：`n = len(docs)` / `ok = xs subsetOf ("a","b")`。
     *
     * ## 与 `assign` 的分工
     *
     *   `assign`  值是**字段引用或字面量**（纯搬运，运行期直接读/拷）
     *   `expr`    值是**表达式 AST**（要运行期求值：算术、拼接、内建函数）
     *
     * 为什么不用 `assign` 装 AST：那个字段的语义是「值就是它」，混进
     * AST 后 schema 校验会把 `{kind:"call"}` 当成普通 JSON 对象 ——
     * 与「字面量对象」无法区分。
     *
     * ## 目标类型
     *
     * 与 `assign` 一样，目标字段必须**已有类型**（由生产者或契约定义），
     * 表达式的推导类型要与它一致 —— 那是 checker 不动点推导的事。
     */
    expr: z.record(z.string(), z.unknown()).nullish(),
  }),

  /* ── fail：被触发即让整条 flow 失败 ── */
  z.object({
    kind: only("fail"),
    ...BaseNode,
    failure: z.enum(["critical", "retryable"]),
    message: z.string().min(1),
    detailFrom: z.string().nullish(),
  }),
]);

export type StoredNode = z.infer<typeof StoredNodeSchema>;

export const StoredFlowSchema = z.object({
  name: z.string().min(1).regex(/^[a-z][a-z0-9_]*$/, "只能用小写字母、数字、下划线"),
  description: z.string().default(""),
  inputs: z.record(z.string(), FieldTypeSchema).nullish(),
  outputs: z.record(z.string(), FieldTypeSchema).nullish(),
  requiredOutputs: z.array(z.string()).nullish(),
  nodes: z.array(StoredNodeSchema).min(1),
  /**
   * **全字段类型表**（checker 的不动点推导收敛结果）。
   *
   * ## 为什么存在 StoredFlow 里
   *
   * 类型推导有且只有一处权威：`checkFlow` 的 `TypeEnv.fixpoint()`。
   * 但运行期拿到的是**从库里反序列化的 StoredFlow** —— 它没有源码、
   * 没法重跑 checker。如果引擎自己再推一遍，就必然出现两套实现：
   *
   *     b = [];            ← 不动点能从 output.tags 反推出 array<str>
   *     output.tags = b;     单遍扫描推不出，报「元素类型未定」
   *
   * 实测就是这条：源码检查通过、物化却失败。
   *
   * 所以 lower 时就把收敛结果**冻结进定义**，运行期只读不算 ——
   * 存进库的是哪份类型，跑的就是哪份，不可能漂移。
   */
  fieldTypes: z.record(z.string(), FieldTypeSchema).nullish(),

  /*
   * 模板宏：`helper name(params)` 的定义。
   *
   * 宏是**纯文本替换**，不产生节点、不进字段表。存在这里是为了让
   * 运行期渲染和编译期检查都能拿到同一份定义。
   */
  macros: z
    .record(
      z.string(),
      z.object({
        name: z.string(),
        params: z.array(z.string()),
        body: z.string(),
        /** 表达式体 promptfn：body 为空、按此表达式求值（模板体用 body）。 */
        exprBody: z.string().optional(),
      }),
    )
    .optional(),
  updatedAt: z.number().default(0),
});

export type StoredFlow = z.infer<typeof StoredFlowSchema>;


/**
 * 校验字段路径是否都以已声明的根字段开头。
 *
 * 纯数据校验，不涉及存储 —— 所以留在 cflows 里。
 */
export function validateFieldPaths(
  table: ReadonlyMap<string, unknown>,
  paths: readonly string[],
): string[] {
  const roots = new Set([...table.keys()].map((k) => k.split(".")[0]!));
  const bad: string[] = [];
  for (const p of paths) {
    const root = p.split(".")[0]!;
    if (!roots.has(root) && !p.startsWith("output.")) bad.push(p);
  }
  return bad;
}
