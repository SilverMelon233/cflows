import { err, ok, type Result } from "neverthrow";
import { NodeKind } from "@silvermelon233/cflows-schema";
import { z } from "zod";

import type { AnyNode } from "./nodes.js";
import { toZod, toZodPlain, fromJsonSchema, type FieldType } from "@silvermelon233/cflows-schema";
import type { StoredFlow, StoredNode } from "./store.js";
import { getFunction } from "./functions.js";
import { expandBlocks } from "@silvermelon233/cflows-schema";
import { lookupFunction } from "./fn-lookup.js";
import {
  resolveInTable,
  UNRESOLVED,
  sameShape,
  ignoreNullishField,
  fieldKindName,
} from "@silvermelon233/cflows-schema";
import { fieldsIn, type Cond } from "@silvermelon233/cflows-schema";
import { fatalFailure, type NodeFailure } from "./compile.js";

/**
 * zod schema → FieldType。
 *
 * 用于「从函数注册表 / 场景契约推导字段类型」—— 那些地方拿到的是
 * zod schema，而 world 的字段表用的是 FieldType。
 *
 * 转换失败返回 null（含联合类型等 FieldType 表达不了的形状）。
 */
function toFieldType(schema: unknown): FieldType | null {
  try {
    return fromJsonSchema(z.toJSONSchema(schema as never, { io: "output" }) as unknown);
  } catch {
    return null;
  }
}

export interface MaterializeError {
  readonly flow: string;
  readonly issues: readonly string[];
}

export interface MaterializeContext {
  readonly contract?: {
    readonly input: import("@silvermelon233/cflows-schema").FieldType;
    readonly output: Record<string, import("@silvermelon233/cflows-schema").FieldType>;
  };
  /**
   * 全字段类型表（来自 `flow.fieldTypes`，checker 不动点推导的冻结结果）。
   *
   * 有它之后，prompt 的输入类型可以填**真实类型**而不是占位 ——
   * 这是「先收集类型、再物化」的顺序带来的首要收益。
   *
   * 不传时退化成旧行为（占位），仅供只关心字段名、不关心类型的调用方
   * （如编辑器的结构预览）。
   */
  readonly fieldTypes?: ReadonlyMap<string, import("@silvermelon233/cflows-schema").FieldType>;

  /**
   * 模板静态分析 —— 抽出「读了哪些字段」与「声明了哪些局部变量」。
   *
   * ## 为什么是注入而不是 import
   *
   * 模板语法属于 **dsl 包**，而 engine 不能依赖 dsl（否则 dsl ↔ engine
   * 成环）。所以由调用方把解析器传进来。
   *
   * 不传时退化为「解析不出输入」—— prompt 节点会报缺 inputs。
   */
  readonly templateRefs?: (template: string) => {
    readonly fields: readonly string[];
    readonly locals: ReadonlySet<string>;
  };

  /**
   * 把**表达式 AST** 编译成求值函数。
   *
   * ## 为什么是注入
   *
   * AST 求值器（`evalValue`）在 **dsl 包**。engine 不能依赖 dsl
   * （dsl → engine，反向会成环）。所以由调用方把编译器传进来。
   *
   * 不传时：`expr` 赋值会被报错（没有求值能力）。
   */
  readonly compileExpr?: (
    ast: unknown,
  ) => (read: (field: string) => unknown) => unknown;

  /**
   * 查函数声明（编译期推导 `function` 节点的输出类型）。
   *
   * 不传时退化用**全局注册表**（`getFunction`）—— 那是常见用法。
   * 想跑两套互不干扰的函数表时显式传入。
   */
  readonly resolveFunction?: (name: string) => {
    readonly outputs: Readonly<Record<string, unknown>>;
  } | undefined;
}

/**
 * flow 从外部读进来的字段。
 *
 * ## `input` 是**隐式**字段
 *
 * 整个请求体就是 world 里的 `input`，由宿主在 dispatch 时注入（`seeds`）。
 * `.flow` 里直接读 `input.xxx.yyy`，**不需要**任何接线语句、也没有
 * `request` 节点。
 *
 * 早期版本要作者写 `input request.history;` 之类的样板来「接一根线」，
 * 那既啰嗦、又让 `.flow` 暴露了引擎的内部结构（节点图）。现在
 * 「外部数据从哪来」只有一条规则：**
 *
 *     input / output 是两个隐式端点，其余字段都是中间产物。
 *
 * `input` 保留在返回值里，是为了让下游（编辑器、派生响应）知道
 * 「这个 flow 需要一个输入字段」。
 */
export function deriveInputs(
  flow: StoredFlow,
  contract?: MaterializeContext["contract"],
): Record<string, import("@silvermelon233/cflows-schema").FieldType> {
  const out: Record<string, import("@silvermelon233/cflows-schema").FieldType> = {};

  /*
   * 兼容早期写法：`request` 节点仍在 schema 里（已 lower 出来的存量定义
   * 可能还有），把它们也纳入。
   */
  for (const n of flow.nodes) {
    if (n.kind !== "request") continue;
    for (const [worldKey, path] of Object.entries(n.from)) {
      out[worldKey] = contract
        ? (typeAtPath(contract.input, path) ?? contract.input)
        : { kind: "str" };
    }
  }

  /* 隐式 `input`：整个请求体 */
  if (contract?.input) out["input"] = contract.input;

  return out;
}

export function deriveOutputs(
  flow: StoredFlow,
  contract?: MaterializeContext["contract"],
): Record<string, import("@silvermelon233/cflows-schema").FieldType> {
  /*
   * 响应字段 = **被写入的 `output.*`**。
   *
   * 早先只看 output 节点的 `from`，因为那时所有 `output.x = ...` 都被
   * lower 重定向到 `__out.x`、再补一个 output 节点汇总。现在没有这层
   * 搬运了 —— `output.x = ...` 就是普通 assign，直接写 `output.x`。
   */
  const out: Record<string, import("@silvermelon233/cflows-schema").FieldType> = {};
  const add = (worldKey: string): void => {
    if (!worldKey.startsWith("output.")) return;
    const responseKey = worldKey.slice("output.".length);
    const t = contract?.output[responseKey];
    if (t) out[worldKey] = t;
  };

  for (const n of flow.nodes) {
    /*
     * 任何节点**写到** `output.*` 就算响应字段。
     *
     * `to` 是产出型的通用映射（llm / function / prompt 都有），
     * `assign` 的键是直接目标 —— 两者都要看。
     */
    const to = (n as { to?: Record<string, string> }).to ?? {};
    for (const v of Object.values(to)) add(v);
    if (n.kind === "assign") for (const k of Object.keys(n.assign ?? {})) add(k);
    /* 兼容旧定义（还有 output 节点的数据） */
    if (n.kind === "output") for (const k of Object.keys(n.from)) add(k);
  }
  return out;
}

/**
 * **新流程的唯一入口**：收集类型 → 物化节点。
 *
 * ## 为什么封装成一个函数
 *
 * 两步是有顺序的，而且第二步依赖第一步：
 *
 *   ① 读 flow.fieldTypes  类型表随定义存下来（checker 算好后由 lower 冻结）
 *   ② materialize         拿着类型表物化 —— prompt 才能拿到真实类型
 *
 * 如果让调用方自己拼，很容易漏掉第一步（编出来的节点 prompt 输入全是
 * 占位类型，compile 就查不出类型错误）。所以只暴露这一个入口。
 *
 * 需要中间产物（类型表）时用返回值里的 `fieldTypes`。
 */
export function buildNodes(
  flow: StoredFlow,
  ctx: MaterializeContext = {},
): Result<{ nodes: AnyNode<unknown>[]; fieldTypes: ReadonlyMap<string, FieldType> }, MaterializeError> {
  /*
   * **类型表只有一个来源：`flow.fieldTypes`。**
   *
   * 它在 lower 时由 checker 的不动点推导算出、随定义一起冻结（见
   * `lowerFlow`）。运行期拿到的是从库里反序列化的定义，没有源码 ——
   * 所以这里**不重算**，只读。
   *
   * 早先这里调 `collectFieldTypes` 重算一遍，那是引擎层的第二套推导：
   * 单遍扫描、按节点顺序，做不到不动点，也没法从目标反推右值。于是
   * 同一份 flow 会得到两种结论：
   *
   *     b = [];            ← checker 从 output.tags 反推出 array<str>
   *     output.tags = b;     引擎单遍扫到 b 时还不知道，报「元素类型未定」
   *
   * 两套实现必然漂移，所以删掉补算 —— 缺表就是错，不再兜底。
   */
  const fieldTypes = flow.fieldTypes;
  if (!fieldTypes) {
    return err({
      flow: flow.name,
      issues: [
        "定义里没有 fieldTypes（类型表）。" +
          "它由 checkFlow 的不动点推导产出、经 lowerFlow 冻结进定义 —— " +
          "缺它说明这份定义不是走编译链生成的（手搓或旧数据）。",
      ],
    });
  }

  const table: ReadonlyMap<string, FieldType> = new Map(Object.entries(fieldTypes));
  return materialize(flow, { ...ctx, fieldTypes: table }).map((nodes) => ({
    nodes,
    fieldTypes: table,
  }));
}

export function materialize(
  flow: StoredFlow,
  ctx: MaterializeContext = {},
): Result<AnyNode<unknown>[], MaterializeError> {
  const issues: string[] = [];
  const nodes: AnyNode<unknown>[] = [];

  for (const n of flow.nodes) {
    const built = materializeNode(n, issues, ctx, nodes);
    if (built) nodes.push(built);
  }

  if (issues.length > 0) return err({ flow: flow.name, issues });

  /*
   * `input` 是**隐式 seed**（宿主注入），不要求有节点产出它。
   * 其余「输入字段」来自早期的 `request` 节点，仍要求有产出者。
   */
  const produced = new Set<string>();
  for (const n of flow.nodes) {
    if (n.kind === NodeKind.Request) for (const f of Object.keys(n.from)) produced.add(f);
  }
  for (const f of Object.keys(deriveInputs(flow))) {
    if (f === "input") continue; /* 隐式端点 */
    if (!produced.has(f)) {
      issues.push(`输入字段 ${f} 没有对应的 request 节点产出 —— 调用方给了值也没人读`);
    }
  }

  if (issues.length > 0) return err({ flow: flow.name, issues });

  return ok(nodes);
}

function materializeNode(
  n: StoredNode,
  issues: string[],
  ctx: MaterializeContext,
  /*
   * 已经处理过的节点（按 flow 顺序，排在前面的）。
   *
   * output / function 等节点可能用「整块赋值」引用别的节点的全部产出
   * （`from: { result: out1 }`），需要知道 out1 产出了哪些字段。
   * 只允许引用**排在自己前面**的节点 —— 与 world 的因果一致：
   * 后面的节点还没跑，此刻不可能有值。
   */
  done: readonly AnyNode<unknown>[] = [],
): AnyNode<unknown> | null {
  const when = n.when as Cond | undefined;
  /** 作者显式声明的纯依赖（不改值、只等它产出）。 */
  const declaredDeps: readonly string[] = n.deps ?? [];

  switch (n.kind) {
    case "request": {
      const inputRoot = ctx.contract?.input;
      if (!inputRoot) {
        /*
         * 没有场景契约时推不出字段类型。
         * request 的 outputSchema 已禁止手写，所以这是调用方漏传契约。
         */
        issues.push(
          `节点 ${n.id}（request）缺少场景契约，无法推导输入字段类型 —— 调用 materialize 时必须传 ctx.contract`,
        );
        return null;
      }
      const outs: Record<string, z.ZodType> = {};
      for (const [worldKey, path] of Object.entries(n.from)) {
        outs[worldKey] = toZod(typeAtPath(inputRoot, path) ?? inputRoot);
      }
      return {
        kind: "request",
        id: n.id,
        ...(n.label ? { name: n.label } : {}),
        body: bodySchemaOf(n.from, outs),
        from: n.from,
        inputs: {},
        outputs: outs,
      };
    }

    case "function": {
      const specR = getFunction(n.fn);
      if (specR.isErr()) {
        issues.push(
          `节点 ${n.id} 引用的函数 ${n.fn} 未注册。` +
            `可用函数见 GET /api/v1/functions`,
        );
        return null;
      }
      const spec = specR.value;

      /*
       * 入参：`bind` 的值就是它要读的 world 字段名。
       * 校验两件事：参数在函数里存在、函数需要的参数都给了映射。
       */
      const inputKeys = new Set(Object.keys(spec.inputs));
      for (const [param, field] of Object.entries(n.from)) {
        if (!inputKeys.has(param)) {
          issues.push(
            `节点 ${n.id} 把参数 ${param} 映射到 ${field}，但函数 ${n.fn} 没有这个参数（有：${[...inputKeys].join(", ")}）`,
          );
        }
      }
      for (const param of inputKeys) {
        /*
         * 可空参数可以不给映射 —— 函数自己处理 undefined。
         * 必需参数（不接受 undefined）必须显式绑定，否则运行期一定拿到 undefined。
         */
        if (param in n.from) continue;
        const schema = spec.inputs[param] as unknown as {
          safeParse?: (v: unknown) => { success: boolean };
        };
        if (schema.safeParse?.(undefined).success) continue;
        {
          issues.push(`节点 ${n.id} 缺少参数 ${param} 的映射（函数 ${n.fn} 需要它）`);
        }
      }

      /*
       * 出参：默认写到 `<节点id>.<输出键>`，`outBind` 可覆盖。
       *
       *   spec.outputs = { teacherId, workcode, stuId }
       *   outBind 缺省 → 写 deriveRequestParams.teacherId / .workcode / .stuId
       *   outBind.postId → 那个键写到指定字段，其余仍走默认
       *
       * **按名字对应，不按位置** —— 位置对应在 writes 顺序与函数输出
       * 顺序不一致时会整体错位（实测把 teacherId 写进了 stuId）。
       */
      const outBind = n.to ?? {};
      const specOuts = Object.keys(spec.outputs);
      for (const key of Object.keys(outBind)) {
        if (!(key in spec.outputs)) {
          issues.push(
            `节点 ${n.id} 的 outBind 指定了 ${key}，但函数 ${n.fn} 没有这个输出（有：${specOuts.join(", ")}）`,
          );
        }
      }

      /** 输出键 → 目标 world 字段。 */
      const targets: Record<string, string> = {};
      for (const key of specOuts) {
        targets[key] = outBind[key] ?? `${n.id}.${key}`;
      }

      const writes: Record<string, import("@silvermelon233/cflows-schema").FieldType> = {};
      for (const key of specOuts) {
        const t = toFieldType(spec.outputs[key]!);
        if (!t) {
          issues.push(`函数 ${n.fn} 的输出 ${key} 无法转成字段类型（含联合类型？）`);
          continue;
        }
        writes[targets[key]!] = t;
      }

      /*
       * reads 用函数参数的类型。
       *
       * 若参数声明为可空（`z.string().nullish()`）而字段非空，compileFlow
       * 的比对会报「读取类型不符」。那不是数据错误，而是**声明粒度**不同 ——
       * 参数可空是「允许不传」，字段非空是「生产者一定产出」。
       * 这种情况下把可空收窄成非空即可（见下）。
       */
      /*
       * reads 的类型从**字段表**取，不从函数参数取。
       *
       * 函数参数和世界字段的声明粒度天然不同：
       *   - 参数常写 `z.string().nullish()`（「调用方可以不给」）
       *   - 字段由生产者决定，可能非空
       * 两者对不上是常态，不是错误。若这里填参数类型，compileFlow 的
       * 「读取类型不符」会误报（实测每一对都报）。
       *
       * 所以字段类型留空（`null` 表示「按生产者推导」），
       * compileFlow 用它自己维护的字段表填充。
       */
      /*
       * reads = bind 的字段 + when 引用的字段。
       *
       * `when` 里引用的字段**也必须是 inputs** —— 节点只订阅 inputs，
       * 字段变化时才会被唤醒。漏了的话条件会被过早求值并永久判假
       * （compileFlow 会报「when 字段未声明为输入」）。
       */
      const reads: Record<string, import("@silvermelon233/cflows-schema").FieldType> = {};
      for (const [param, field] of Object.entries(n.from)) {
        const t = toFieldType(spec.inputs[param]!);
        if (t) reads[field] = t;
      }
      /* when 引用的字段 + 作者声明的 —— 都只判定 / 排序，不取值 */
      const fnDeps = [
        ...new Set([
          ...declaredDeps,
          ...(n.when ? [...fieldsIn(n.when)] : []),
        ]),
      ].filter((f) => !(f in reads));

      return {
        kind: "function",
        id: n.id,
        ...(n.label ? { name: n.label } : {}),
        inputs: zodOf(reads),
        ...(fnDeps.length > 0 ? { deps: fnDeps } : {}),
        outputs: zodOf(writes),
        ...(when ? { when } : {}),
        impl: async (input) => {
          const args: Record<string, unknown> = {};
          for (const [param, field] of Object.entries(n.from)) {
            args[param] = input[field];
          }
          const r = await spec.impl(args, {});
          if (r.isErr()) return r as Result<Record<string, unknown>, NodeFailure>;

          const mapped: Record<string, unknown> = {};
          for (const key of specOuts) {
            mapped[targets[key]!] = r.value[key];
          }
          return ok(mapped);
        },
      };
    }

    case "prompt": {
      /*
       * 输入字段从**模板静态解析**得到 —— 没有手写 inputSchema。
       *
       * `variableRefsIn` 用 Handlebars 的 AST 抽出所有变量路径，
       * 自动排除 helper 名、块内局部变量、`@index` 这类内部变量。
       *
       * 类型写 **nullish str 占位**。
       *
       * 为什么是 nullish 而不是非空 str：
       *   - 真实类型只有生产者知道，prompt 没有主张（compileFlow 会跳过占位比对）
       *   - 但**可达性证明**会读这个类型判断「这个输入是不是必需」——
       *     模板变量可能指向可空字段（如 `genPlanning.branch`），
       *     写成非空会让 z3 认为「必须等它有值」，从而误报覆盖不全
       *
       * `when` 引用的字段也必须进 inputs，否则条件会被过早求值。
       */
      /*
       * 模板变量必须进 `inputs` —— **不能只进 deps**。
       *
       * `deps` 的语义是「等它产出，但**不读值**」，值不会传给节点。
       * 而 prompt 渲染时要从 input 里取值（`buildPromptScope` 按点路径摊平），
       * 放到 deps 里会导致模板拿到全空 —— 实测模型因此报「facts 为空」。
       *
       * 类型写 `str` 占位：prompt 的输入**不做类型校验**（Handlebars 是弱类型，
       * 变量会被展开成元素属性），compileFlow 会跳过这个占位。
       */
      /*
       * `inputs` 里存**模板变量的完整路径**（`feedback.context.scope.planName`）。
       *
       * world 的键是生产者声明的字段名，可能更短（`feedback.context`）。
       * 两者的对齐由 `dispatch` 的 `worldValueAt()` 负责：它按最长前缀
       * 找到 world 里的字段，再沿剩余路径下钻。这样
       *
       *   - prompt 能拿到完整的点路径（buildPromptScope 按它摊平）
       *   - world 不用为每个叶子路径各存一份
       *
       * 类型写 nullish str 占位：模板变量可能指向可空字段，不构成
       * 「必须产出」的硬前提（compileFlow 会跳过这个占位）。
       */
      /*
       * 输入字段从**模板静态解析**得到 —— 没有手写 inputSchema。
       *
       * ## 类型必须是真实的
       *
       * 每条引用的类型都用 `ctx.fieldTypes`（来自 `flow.fieldTypes`，lower 时冻结好
       * 算好）按最长前缀下钻得到，**没有任何占位**。
       *
       * 为什么不允许占位：占位意味着 compile 必须跳过类型校验，于是
       * 「模板把 object 当字符串输出」这类错误查不出来 —— 运行期
       * Handlebars 会渲染成 `[object Object]`，静默产出垃圾。
       *
       * 拿不到类型表就是调用方的错（顺序错了），直接报错而不是降级。
       */
      if (!ctx.fieldTypes) {
        issues.push(
          `节点 ${n.id}（prompt）缺少字段类型表 —— 定义的 fieldTypes 不见了，` +
            `再把结果作为 ctx.fieldTypes 传入。prompt 的输入类型不能靠占位推导。`,
        );
        return null;
      }

      const reads: Record<string, import("@silvermelon233/cflows-schema").FieldType> = {};
      const realTypeOf = (field: string): import("@silvermelon233/cflows-schema").FieldType | null =>
        resolveInTable(ctx.fieldTypes!, field);

      /*
       * 找不到类型的字段**也要进 inputs**，用一个标记类型占位。
       *
       * 为什么不能直接跳过：compile 只检查「inputs 里有的字段」——
       * 跳过后它看不见这个引用，于是 `{{不存在的字段}}` 永远不报错
       * （实测漏报）。放进 inputs 才能让 compile 报 `unknown-field`。
       *
       * 类型用 `{ kind: "str", nullish: true, description: "__unresolved__" }`
       * 这个特殊标记 —— compile 见到它会跳过类型比对，只做存在性检查。
       */
      const unresolved = (): import("@silvermelon233/cflows-schema").FieldType => ({
        kind: "str",
        nullish: true,
        description: UNRESOLVED,
      });

      /*
       * 模板里的局部变量（`for plan in g.plans` 的 `plan` / `g`、
       * `with ... as pb` 的 `pb`）不是 world 字段，不能进 inputs。
       */
      const refs = ctx.templateRefs?.(n.template);
      const locals = refs?.locals ?? new Set<string>();
      for (const field of refs?.fields ?? []) {
        if (locals.has(field.split(".")[0]!)) continue;

        /*
         * 把路径折叠到**字段表里真实存在的最长前缀**。
         *
         * 模板可以写 `course.currentTime`，而 world 里只有生产者声明的
         * `course`（它是一个对象，`currentTime` 是其成员）。若把完整路径
         * 当字段名塞进 inputs，compile 会报「没有节点产出 course.currentTime」。
         *
         * 取最长前缀而不是首段：既支持 `feedback.context.query`（前缀
         * `feedback.context` 是真实字段），也不至于把一个不相干的短名字
         * 误当父字段。
         */
        const resolved = realTypeOf(field) ? field : longestKnownPrefix(field, realTypeOf);
        reads[resolved] = realTypeOf(resolved) ?? unresolved();
      }
      if (when)
        for (const f of fieldsIn(when)) {
          if (f in reads) continue;
          reads[f] = realTypeOf(f) ?? unresolved();
        }

      /* 作者显式声明的纯依赖（只等产出、不读值）仍走 deps */
      const deps = declaredDeps.filter((f) => !(f in reads));

      return {
        kind: "prompt",
        id: n.id,
        ...(n.label ? { name: n.label } : {}),
        inputs: zodOf(reads),
        ...(deps.length > 0 ? { deps } : {}),
        /*
         * 输出恒为「一段文本」。默认写 `<节点id>.text`；
         * outBind 可以额外指定目标（多个同类节点互斥写同一字段的场景）。
         */
        outputs: {
          [n.to?.["text"] ?? `${n.id}.text`]: z.string(),
        },
        template: n.template,
        ...(when ? { when } : {}),
      };
    }

    case "llm": {
      if (n.mode === "text" && n.outputSchema) {
        issues.push(
          `节点 ${n.id} 是 text 模式，不该有 outputSchema（输出恒为一段文本）`,
        );
        return null;
      }

      let schema: z.ZodType | undefined;
      let rename: Record<string, string> | undefined;

      if (n.mode === "object") {
        const derived = deriveObjectIo(n, issues);
        if (!derived) return null;
        schema = derived.schema;
        rename = derived.rename;
      }

      /*
       * llm 的输入：system / user 各来自一个字段，**必须是字符串**。
       *
       * 这里写真实的 `str` 类型 —— 校验会确认生产者确实产出字符串
       * （把数组塞进 user_prompt 是明确的错误）。
       */
      const llmInputs: Record<string, import("@silvermelon233/cflows-schema").FieldType> = {
        [n.from.user_prompt]: { kind: "str" },
      };
      if (n.from.system_prompt) llmInputs[n.from.system_prompt] = { kind: "str" };
      /* when 引用的字段 + 作者声明的 —— 纯依赖 */
      const llmDeps = [...new Set([...declaredDeps, ...(when ? [...fieldsIn(when)] : [])])].filter(
        (f) => !(f in llmInputs),
      );

      return {
        kind: "llm",
        id: n.id,
        ...(n.label ? { name: n.label } : {}),
        inputs: zodOf(llmInputs),
        ...(llmDeps.length > 0 ? { deps: llmDeps } : {}),
        outputs: zodOf(expandWrites(n)),
        mode: n.mode,
        ...(schema ? { schema } : {}),
        /* system / user 各来自一个字段 —— 不做任何拼接 */
        from: {
          ...(n.from.system_prompt ? { system_prompt: n.from.system_prompt } : {}),
          user_prompt: n.from.user_prompt,
        },
        /*
         * 节点级的调模型参数，**全部透传**（不填则用档位默认值）。
         * 见 store.ts 里 slots 的注释。
         */
        slots: {
          profile: n.slots.profile,
          ...(n.slots.model ? { model: n.slots.model } : {}),
          ...(n.slots.maxAttempts != null ? { maxAttempts: n.slots.maxAttempts } : {}),
          ...(n.slots.backoffMs ? { backoffMs: n.slots.backoffMs } : {}),
          ...(n.slots.fallbackModel ? { fallbackModel: n.slots.fallbackModel } : {}),
        },
        ...(rename ? { rename } : {}),
        ...(when ? { when } : {}),
      };
    }

    case "output": {
      const contract = ctx.contract?.output;
      /*
       * 没有契约时无法推导响应字段的类型 —— output 节点没地方声明它
       * （这正是「writes 自动化」的代价）。契约总是由场景提供，
       * 缺契约说明调用方（通常是测试）没传 ctx.contract。
       */
      if (!contract) {
        issues.push(
          `节点 ${n.id}（output）缺少场景契约，无法推导响应字段类型 —— 调用 materialize 时必须传 ctx.contract`,
        );
        return null;
      }
      /*
       * 展开「整块赋值」：`from: { result: out1 }` → 
       * `output.blocked ← out1.blocked` 等逐字段映射。
       *
       * 前置条件：out1 必须排在当前 output 节点**前面**，且它的字段
       * 都以 `out1.` 为前缀（默认如此；用 `to` 改写过就不是了）。
       */
      const nodeIds = new Set(done.map((x) => x.id));
      const producedOf = (id: string): readonly string[] => {
        const src = done.find((x) => x.id === id);
        return src ? Object.keys(src.outputs) : [];
      };
      const { flat, errors, blocks } = expandBlocks(n.from, nodeIds, producedOf);
      for (const e of errors) issues.push(`节点 ${n.id}：${e}`);
      if (errors.length > 0) return null;

      const outs: Record<string, z.ZodType> = {};
      for (const worldKey of Object.keys(flat)) {
        const responseKey = worldKey.startsWith("output.")
          ? worldKey.slice("output.".length)
          : worldKey;
        const t = contract[responseKey];
        if (!t) {
          issues.push(
            `节点 ${n.id} 的 from 声明了响应键 ${responseKey}，` +
              `但场景契约里没有这个字段（有：${Object.keys(contract).join(", ")}）`,
          );
          continue;
        }
        outs[worldKey] = toZod(t);
      }
      /*
       * reads 从展开后的 value 推导 —— 那是它要读的 world 字段。
       * 类型用契约里对应响应键的类型（同一条 from 的两端是同一个值）。
       */
      const reads: Record<string, z.ZodType> = {};
      for (const [responseKey, worldKey] of Object.entries(flat)) {
        const rk = responseKey.startsWith("output.")
          ? responseKey.slice("output.".length)
          : responseKey;
        const t = contract[rk];
        if (t) reads[worldKey] = toZod(t);
      }

      return {
        kind: "output",
        id: n.id,
        ...(n.label ? { name: n.label } : {}),
        inputs: reads,
        outputs: outs,
        /* 保存展开后的扁平映射 —— 运行期按字段读取，不认块语法 */
        from: flat,
        ...(when ? { when } : {}),
      };
    }

    case "assign": {
      /*
       * assign：把字段或字面量写进目标字段。**不声明类型。**
       *
       * 目标字段的类型必须已经存在（别的节点产出 / 场景响应契约）。
       * 查不到就是错误 —— 那等于让 assign 偷偷定义类型，类型来源就散了。
       *
       * 这里做三件事：
       *   ① 目标字段必须能查到类型（否则报错）
       *   ② 字段引用的右侧必须能查到类型（否则是写错字段名）
       *   ③ 字面量的右侧用**目标类型**校验一次
       *      （`[]` 对 `array<{...}>` 合法、`{a:1}` 对 object 逐字段校验）
       */
      const typeTable = ctx.fieldTypes;
      if (!typeTable) {
        issues.push(
          `节点 ${n.id}（assign）缺少字段类型表 —— 定义的 fieldTypes 不见了`,
        );
        return null;
      }

      const reads: Record<string, import("@silvermelon233/cflows-schema").FieldType> = {};
      const from: Record<string, string> = {};
      const literal: Record<string, unknown> = {};
      const outs: Record<string, z.ZodType> = {};

      for (const [target, raw] of Object.entries(n.assign)) {
        const targetType = resolveInTable(typeTable, target);
        if (!targetType) {
          issues.push(
            `节点 ${n.id}（assign）的目标 ${target} 没有类型 ——` +
              ` assign 不声明类型，目标必须是别的节点产出或场景响应字段`,
          );
          continue;
        }
        outs[target] = toZod(targetType);

        /* `{ literal: x }` 显式字面量；非字符串一律当字面量 */
        const isExplicitLiteral =
          typeof raw === "object" &&
          raw !== null &&
          !Array.isArray(raw) &&
          Object.keys(raw).length === 1 &&
          "literal" in (raw as object);
        const literalValue: unknown = isExplicitLiteral
          ? (raw as { literal: unknown }).literal
          : raw;
        const treatAsField = !isExplicitLiteral && typeof raw === "string";

        if (treatAsField) {
          const srcType = resolveInTable(typeTable, raw as string);
          if (!srcType) {
            issues.push(
              `节点 ${n.id}（assign）的源字段 ${String(raw)} 不存在 ——` +
                ` 要么改成已存在的字段，要么用 { literal: ... } 声明这是字面量`,
            );
            continue;
          }
          /*
           * 赋值两端必须同形 —— assign 只搬值、不改形状。
           * 允许「可空 vs 非空」的差异（同一个值在不同声明粒度下可空性不同），
           * 但 object vs array、字段名不同是真错误。
           */
          if (!sameShape(ignoreNullishField(srcType), ignoreNullishField(targetType))) {
            issues.push(
              `节点 ${n.id}（assign）把 ${String(raw)}（${fieldKindName(srcType)}）` +
                ` 赋给 ${target}（${fieldKindName(targetType)}）—— 形状不一致`,
            );
            continue;
          }
          from[target] = raw as string;
          reads[raw as string] = srcType;
          continue;
        }

        /* 字面量：用目标类型校验 */
        const parsed = toZod(targetType).safeParse(literalValue);
        if (!parsed.success) {
          issues.push(
            `节点 ${n.id}（assign）的字面量赋给 ${target} 类型不符：` +
              `${parsed.error.message}`,
          );
          continue;
        }
        literal[target] = literalValue;
      }

      /*
       * ── 表达式赋值：`n = len(docs)` ──
       *
       * `expr` 的每个值是 AST，交给调用方注入的编译器转成求值函数。
       * 目标类型同样必须存在（与 assign 一样的规则）。
       */
      const evalExpr: Record<string, (r: (f: string) => unknown) => unknown> = {};
      for (const [target, ast] of Object.entries(n.expr ?? {})) {
        const targetType = resolveInTable(typeTable, target);
        if (!targetType) {
          issues.push(
            `节点 ${n.id}（assign）的表达式目标 ${target} 没有类型 ——` +
              ` assign 不声明类型，目标必须是别的节点产出或场景响应字段`,
          );
          continue;
        }
        outs[target] = toZod(targetType);
        if (!ctx.compileExpr) {
          issues.push(
            `节点 ${n.id}（assign）有表达式赋值，但调用方没有提供 compileExpr ——` +
              ` 无法把 AST 编译成求值函数（materialize 时必须传 \`compileExpr\`）`,
          );
          continue;
        }
        const fn = ctx.compileExpr(ast);
        evalExpr[target] = fn;

        /* 表达式引用的字段进 reads（节点要订阅它们） */
        for (const f of exprFieldsOf(ast)) {
          const t = resolveInTable(typeTable, f);
          if (t) reads[f] = t;
        }
      }

      if (
        Object.keys(from).length === 0 &&
        Object.keys(literal).length === 0 &&
        Object.keys(evalExpr).length === 0
      ) {
        return null;
      }

      /*
       * `when` 引用的字段必须进 deps —— 节点只订阅 inputs/deps，
       * 漏了的话条件会在字段产出前求值，永久判假（compile 也会报
       * undeclared-when-field）。assign 常常正是靠 when 来判断
       * 「哪个分支该兜底」，所以这一条尤其重要。
       */
      const assignDeps = [
        ...new Set([
          ...declaredDeps,
          ...(when ? [...fieldsIn(when)] : []),
        ]),
      ].filter((f) => !(f in reads));

      return {
        kind: "assign",
        id: n.id,
        ...(n.label ? { name: n.label } : {}),
        inputs: zodOf(reads),
        ...(assignDeps.length > 0 ? { deps: assignDeps } : {}),
        outputs: outs,
        from,
        literal,
        ...(Object.keys(evalExpr).length > 0 ? { evalExpr } : {}),
        ...(when ? { when } : {}),
      };
    }

    case "fail": {
      /*
       * 失败节点不产出任何字段，只读输入用于拼错误信息。
       * 有 `when` 时才「可能失败」；没写 `when` 就一定会失败 —— 后者
       * 通常是作者漏写，编译期不会拦，但运行期第一次执行就暴露。
       */
      /*
       * fail 不声明 inputSchema —— 它要读的字段从 `when` 与 `detailFrom`
       * 直接推导（两者本身就是字段引用）。
       */
      /* fail 不读任何值，只要「这些字段有了才能判」→ 全部是纯依赖 */
      const failDeps = new Set<string>(declaredDeps);
      if (when) for (const f of fieldsIn(when)) failDeps.add(f);
      if (n.detailFrom) failDeps.add(n.detailFrom);
      return {
        kind: "fail",
        id: n.id,
        ...(n.label ? { name: n.label } : {}),
        inputs: {},
        ...(failDeps.size > 0 ? { deps: [...failDeps] } : {}),
        outputs: {},
        failure: n.failure,
        message: n.message,
        ...(n.detailFrom ? { detailFrom: n.detailFrom } : {}),
        ...(when ? { when } : {}),
      };
    }
  }
}

function zodOf(table: Record<string, import("@silvermelon233/cflows-schema").FieldType>): Record<string, z.ZodType> {
  return Object.fromEntries(Object.entries(table).map(([k, v]) => [k, toZod(v)]));
}

function bodySchemaOf(
  from: Record<string, string>,
  writes: Record<string, z.ZodType>,
): z.ZodType {
  const shape: Record<string, z.ZodType> = {};
  for (const field of Object.values(from)) {
    const schema = writes[field];
    if (schema) shape[field] = schema;
  }
  return z.object(shape);
}

export function typeAtPath(
  t: import("@silvermelon233/cflows-schema").FieldType | undefined,
  path: string,
): import("@silvermelon233/cflows-schema").FieldType | null {
  if (!t) return null;
  let cur: import("@silvermelon233/cflows-schema").FieldType | undefined = t;
  for (const seg of path.split(".")) {
    if (!cur || cur.kind !== "object") return null;
    cur = cur.fields[seg];
  }
  return cur ?? null;
}

type LlmStoredNode = Extract<StoredNode, { kind: "llm" }>;

function deriveObjectIo(
  n: LlmStoredNode,
  issues: string[],
): { schema: z.ZodType; rename: Record<string, string>; prefix: string } | null {
  if (!n.outputSchema) {
    issues.push(
      `节点 ${n.id} 是 object 模式但没声明 schema —— 输出结构必须由 schema 定义`,
    );
    return null;
  }

  /*
   * object 模式的产出结构**唯一来源是 schema**（模型要看的工具定义，
   * 带每个参数的说明）。
   *
   * 命名空间默认是 `<节点id>`，可用 `outBind` 覆盖：
   *
   *   schema:  { blocked: {...}, branch: {...} }
   *   → 产出 planning.blocked / planning.branch   （若 outBind: {planning: planning}）
   *   → 产出 genPlanning.blocked / genPlanning.branch  （默认）
   *
   * outBind 在这里的语义是「outBind 只有一个键时，它就是命名空间」——
   * 与 function/prompt 的「输出键 → 目标字段」略有不同，因为 object
   * 模式的输出是一整组字段，不是单个值。
   */
  const prefix = Object.values(n.to ?? {})[0] ?? n.id;

  const rename: Record<string, string> = {};
  const shape: Record<string, z.ZodType> = {};
  for (const [bizKey, t] of Object.entries(n.outputSchema)) {
    rename[bizKey] = `${prefix}.${bizKey}`;
    shape[bizKey] = toZodPlain(t);
  }
  return { schema: z.object(shape), rename, prefix };
}

/**
 * object 模式下，把 writes 的「命名空间」展开成真实字段路径。
 *
 *   writes: { planning: { kind: object } }
 *   schema: { blocked: {...}, branch: {...} }
 *   →
 *   { "planning.blocked": {...}, "planning.branch": {...} }
 *
 * 这样下游节点写 `reads: { planning.blocked: ... }` 时能在字段表里找到它。
 * 没有 schema 的节点原样返回（writes 本身就是完整路径）。
 */
function expandWrites(n: LlmStoredNode): Record<string, import("@silvermelon233/cflows-schema").FieldType> {
  /* text 模式：单个文本字段，默认 `<节点id>.text`，to 覆盖 */
  if (!n.outputSchema) {
    const target = n.to?.["text"] ?? `${n.id}.text`;
    return { [target]: { kind: "str" } };
  }

  /* object 模式：outputSchema 里的每个字段落在 `<prefix>.<bizKey>` */
  const prefix = Object.values(n.to ?? {})[0] ?? n.id;
  const out: Record<string, import("@silvermelon233/cflows-schema").FieldType> = {};
  for (const [bizKey, t] of Object.entries(n.outputSchema)) {
    out[`${prefix}.${bizKey}`] = t;
  }
  return out;
}

/**
 * 一条路径在字段表里存在的**最长前缀**。
 *
 *   course.currentTime            → course（若 course 是字段）
 *   feedback.context.query        → feedback.context
 *   nope.a.b                      → nope（都查不到时退回首段，交给 compile 报错）
 */
function longestKnownPrefix(
  path: string,
  known: (field: string) => unknown,
): string {
  const segs = path.split(".");
  for (let i = segs.length; i >= 1; i--) {
    const p = segs.slice(0, i).join(".");
    if (known(p)) return p;
  }
  return segs[0]!;
}

/**
 * 默认函数解析器：查全局注册表。
 *
 * 放在文件末尾是为了避免循环依赖（`fn-registry` → `compile` → `materialize`）。
 * 动态 import 也不行（那是异步的），所以直接静态 import —— 实际的循环在
 * ESM 下由「用到时才求值」兜住。
 */
function defaultResolveFunction(name: string): { readonly outputs: Readonly<Record<string, unknown>> } | undefined {
  return lookupFunction(name);
}

/**
 * 递归找出表达式 AST 里引用的字段路径。
 *
 * `n = len(docs)` 的 AST 里 `docs` 是字段引用 —— 节点必须订阅它，
 * 否则运行期读到 undefined。
 */
function exprFieldsOf(ast: unknown): string[] {
  const out = new Set<string>();
  const walk = (node: unknown): void => {
    if (!node || typeof node !== "object") return;
    const o = node as Record<string, unknown>;
    if (o["kind"] === "field" && typeof o["path"] === "string") out.add(o["path"]);
    for (const v of Object.values(o)) {
      if (Array.isArray(v)) for (const x of v) walk(x);
      else if (v && typeof v === "object") walk(v);
    }
  };
  walk(ast);
  return [...out];
}
