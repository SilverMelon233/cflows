/**
 * 第一步：从 flow 定义推导出**全部字段的类型表**。
 *
 * ## 为什么要有这一步
 *
 * 原来的顺序是「materialize → compile」，而 materialize 在推导 prompt 的
 * 输入类型时，用的是**占位符** `{ kind: "str", nullish: true }`：
 *
 *     for (const field of variableRefsIn(n.template)) {
 *       reads[field] = { kind: "str", nullish: true };   // 假的
 *     }
 *
 * 原因是它不知道怎么拿到真实类型 —— 而 compile 才建字段表。这是个鸡生蛋：
 *
 *     compile 需要节点的 inputs 类型（FlowDef 的契约）
 *     inputs 的类型需要字段表
 *     字段表需要所有节点的 outputs
 *     outputs 需要 materialize 的推导
 *
 * ## 破局点：outputs 不依赖其他节点
 *
 * 逐节点核对：
 *
 *     request   契约 ctx.contract.input          ← 外部
 *     function  函数注册表 spec.outputs           ← 全局
 *     llm       自己的 outputSchema               ← 自身声明
 *     prompt    恒为 <id>.text : str              ← 常量
 *     output    契约 ctx.contract.output          ← 外部
 *     fail      无 outputs                        ← 空
 *
 * **没有任何节点的 outputs 依赖其他节点的 outputs。** 所以「产出类型表」
 * 可以独立算出来，不需要先编译。
 *
 * ## 新顺序
 *
 *     ① collectFieldTypes   产出类型表（本文件）
 *     ② compileFlow         建依赖图、校验类型（拿着类型表，inputs 不再需要占位）
 *     ③ materialize         按类型表生成可执行节点
 *     ④ bindNodes           挂上 run()
 *
 * 这样 prompt 的输入类型是**真实的**，compile 能发现：
 *
 *   · 模板把 object 直接当字符串输出（会渲染成 [object Object]）
 *   · 引用了不存在的字段
 */

import { z } from "zod";

import type { FieldType } from "./field-type.js";
import { fromJsonSchema } from "./field-type.js";
import type { StoredFlow, StoredNode } from "./flow-def.js";
import { NodeKind } from "./node-kind.js";
import { normalizeIndexPath, typeAtPathTolerant } from "./field-path.js";
import { TypeEnv } from "./type-env.js";

/** 本文件内部用短名（re-export 见文件末尾）。 */
const typeAtPath = typeAtPathTolerant;

/**
 * 按点路径下钻取类型 —— 实现已下移到 `field-path.ts`（避免与 type-env 循环依赖），
 * 这里只做 re-export，既有调用方无需改动。
 */
export { typeAtPathTolerant as typeAtPath } from "./field-path.js";

/**
 * 「这个字段的类型解析不出来」的标记（写在 `FieldType.description` 里）。
 *
 * materialize 对模板里引用但类型表里找不到的字段，用这个占位把它**塞进
 * inputs** —— 目的不是给类型，而是让 compile 能看见这个引用并报
 * `unknown-field`。跳过它会导致漏报（实测 `{{不存在的字段}}` 不报错）。
 *
 * compile 见到这个标记时：**只做存在性检查，跳过类型比对**。
 */
export const UNRESOLVED = "__unresolved__";

/** zod schema → FieldType（联合类型等表达不了的返回 null）。 */
function toFieldType(schema: unknown): FieldType | null {
  try {
    return fromJsonSchema(z.toJSONSchema(schema as never, { io: "output" }) as unknown);
  } catch {
    return null;
  }
}

export interface FlowContract {
  readonly input: FieldType;
  readonly output: Record<string, FieldType>;
}

/** 一次推导的结果：字段 → 类型 + 每个节点产出的字段列表。 */
export interface FieldTypeTable {
  /** 全字段类型表（`feedback.context`、`genPlanning.branch`、`output.text` …）。 */
  readonly types: ReadonlyMap<string, FieldType>;
  /** 节点 id → 它产出的字段路径（按节点归属，用于整块赋值 / 错误定位）。 */
  readonly producedByNode: ReadonlyMap<string, readonly string[]>;
  /** 推导过程中的错误（如函数未注册、契约缺失）。 */
  readonly issues: readonly string[];
}

/**
 * 推导全部**产出**字段的类型。
 *
 * 只看每个节点声明了什么、产出到哪，**不看它读什么** —— 那是第二步的事。
 */
/**
 * 查一个函数的声明（输入/输出 schema）。
 *
 * ## 为什么是参数而不是 import
 *
 * 函数注册表是**宿主的事**：cflows 只定义「函数节点怎么编译/执行」，
 * 不规定有哪些函数。业务方注入自己的（查知识库、查订单…）。
 *
 * 早期这里直接 import 了项目内的 `getFunction`，导致引擎与业务函数耦合，
 * 拆包时才发现 —— 现在改为显式传入。
 */
export type FunctionResolver = (name: string) => {
  readonly outputs: Readonly<Record<string, unknown>>;
} | undefined;

export function collectFieldTypes(
  flow: StoredFlow,
  contract?: FlowContract,
  resolveFunction?: FunctionResolver,
): FieldTypeTable {
  /*
   * 用**统一的类型环境**（TypeEnv）而不是裸 Map。
   *
   * 改造前这里是 8 处裸 `declare(...)` —— 没有任何冲突检查，
   * 后写的静默覆盖先写的。实测：prompt 把 `same.field` 写成 str、
   * llm 把它写成 int，这一层直接给出 `int` 且 issues 为空。
   *
   * TypeEnv 的 `declare()` 是唯一写入口，冲突在那里统一报。
   */
  const env = new TypeEnv();
  /** 契约是权威来源，先入表（不参与冲突检测）。 */
  if (contract) {
    /*
     * `input` 是**隐式端点**：整个请求体就是它，由宿主注入。
     * 不 seed 的话 `.flow` 里所有 `input.xxx` 都会被判「未知字段」。
     */
    env.seed("input", contract.input);
    for (const [k, t] of Object.entries(contract.output)) env.seed(`output.${k}`, t);
  }
  const producedByNode = new Map<string, string[]>();
  const issues: string[] = [];

  /**
   * object 模式的 llm：命名空间默认是节点 id，可用 `to` 覆盖。
   *
   *   outputSchema: { blocked, branch }
   *   → genPlanning.blocked / genPlanning.branch
   *
   * `to: { planning: planning }` → planning.blocked / planning.branch
   */
  const llmNamespace = (n: Extract<StoredNode, { kind: "llm" }>): string =>
    Object.values(n.to ?? {})[0] ?? n.id;

  for (const n of flow.nodes) {
    const produced: string[] = [];

    switch (n.kind) {
      case NodeKind.Request: {
        /*
         * `from` 的键是 world 字段名，值是 body 路径。
         * 类型从契约按路径查（`typeAtPath`），查不到时用整个 input 契约兜底
         * —— 那通常意味着 `from` 写了个不存在的 body 路径，由 compile 报。
         */
        for (const [worldKey, bodyPath] of Object.entries(n.from)) {
          const t = contract ? (typeAtPath(contract.input, bodyPath) ?? contract.input) : null;
          if (t) {
            declare(worldKey, t);
            produced.push(worldKey);
          } else if (!contract) {
            issues.push(
              `节点 ${n.id}（request）缺少场景契约，无法推导输入字段 ${worldKey} 的类型`,
            );
          }
        }
        break;
      }

      case NodeKind.Function: {
        const spec = resolveFunction?.(n.fn);
        if (!spec) {
          issues.push(
            resolveFunction
              ? `节点 ${n.id} 引用的函数 ${n.fn} 未注册`
              : `节点 ${n.id} 引用了函数 ${n.fn}，但调用方没有提供函数解析器（resolveFunction）`,
          );
          break;
        }
        /*
         * 输出键 → 目标字段：默认 `<节点id>.<输出键>`，`to` 可覆盖。
         * 与 materialize 的 `targets[key] = outBind[key] ?? 节点id.key` 一致。
         */
        const outBind = n.to ?? {};
        for (const [key, schema] of Object.entries(spec.outputs)) {
          const target = outBind[key] ?? `${n.id}.${key}`;
          const t = toFieldType(schema);
          if (!t) {
            issues.push(`函数 ${n.fn} 的输出 ${key} 无法转成字段类型（含联合类型？）`);
            continue;
          }
          declare(target, t);
          produced.push(target);
        }
        break;
      }

      case NodeKind.Prompt: {
        /* 输出恒为一段文本。默认 `<节点id>.text`，`to` 可覆盖。 */
        const target = n.to?.["text"] ?? `${n.id}.text`;
        declare(target, { kind: "str" });
        produced.push(target);
        break;
      }

      case NodeKind.Llm: {
        if (n.mode === "text") {
          if (n.outputSchema) {
            issues.push(`节点 ${n.id} 是 text 模式，不该有 outputSchema（输出恒为一段文本）`);
            break;
          }
          const target = n.to?.["text"] ?? `${n.id}.text`;
          declare(target, { kind: "str" });
          produced.push(target);
          break;
        }

        /* object 模式：输出结构唯一来源是 outputSchema */
        if (!n.outputSchema) {
          issues.push(`节点 ${n.id} 是 object 模式但没声明 schema —— 输出结构必须由 schema 定义`);
          break;
        }
        const prefix = llmNamespace(n);
        for (const [bizKey, t] of Object.entries(n.outputSchema)) {
          const target = `${prefix}.${bizKey}`;
          declare(target, t);
          produced.push(target);
        }
        break;
      }

      case NodeKind.Output: {
        /*
         * 响应字段的类型从契约查。
         *
         * 注意：`from` 支持「整块赋值」（`result: out1`），这里要展开。
         * 展开逻辑与 materialize 共用 `expandBlocks`，但此处只需要**目标键**
         * （值来自哪个字段是第二步的事）。
         */
        if (!contract) {
          issues.push(`节点 ${n.id}（output）缺少场景契约，无法推导响应字段类型`);
          break;
        }
        for (const worldKey of Object.keys(n.from)) {
          /*
           * 块赋值的目标（`from: { result: out1 }` 的 `result`）在这里
           * 不知道会不会展开成 `output.blocked` 等 —— 展开依赖源节点的产出，
           * 而源节点可能排在后面。
           *
           * 所以这一步只处理**直接写死的响应键**；块赋值的展开推迟到
           * materialize（那时全部节点的产出都已进类型表）。
           */
          if (isBlockTarget(n.from[worldKey]!)) continue;

          const t = outputTypeOf(contract, worldKey);
          if (!t) {
            issues.push(
              `节点 ${n.id} 的 from 声明了响应键 ${responseKeyOf(worldKey)}，` +
                `但场景契约里没有这个字段（有：${Object.keys(contract.output).join(", ")}）`,
            );
            continue;
          }
          declare(worldKey, t);
          produced.push(worldKey);
        }
        break;
      }

      case NodeKind.Assign: {
        /*
         * assign **不声明类型** —— 它只把值搬到已有字段。
         *
         * 目标字段的类型必须已由别处确定，只有两个来源：
         *
         *   ① 另一个节点的输出（`memories` ← fetchMemory）
         *   ② 场景响应契约（`output.text` ← contract.output.text）
         *
         * 这里把 ② 补进类型表（① 已经在了，按 flow 顺序扫描）。
         * 两者都没有就**不登记** —— materialize 会报「目标没有类型」，
         * 因为那等于让 assign 偷偷声明类型，破坏「每个字段类型唯一可确定」。
         */
        /*
         * `assign` 与 `expr` 都是「往已有字段写值」，目标类型来源相同。
         * 两者都要登记 —— 早先只扫了 `assign`，于是表达式赋值
         * （`ok = x isEmpty`）的目标 `__out.ok` 从未入表，materialize
         * 会报「表达式目标没有类型」。
         */
        for (const target of [
          ...Object.keys(n.assign ?? {}),
          ...Object.keys((n as { expr?: Record<string, unknown> }).expr ?? {}),
        ]) {
          if (env.get(target)) {
            produced.push(target);
            continue;
          }
          const t = contract ? outputTypeOf(contract, target) : null;
          if (t) {
            declare(target, t);
            produced.push(target);
          }
        }
        break;
      }

      case NodeKind.Fail:
        /* 失败节点不产出字段 */
        break;
    }

    if (produced.length > 0) producedByNode.set(n.id, produced);
  }

  return { types: new Map(env.all()), producedByNode, issues };

  /**
   * 登记一个产出类型；冲突转成 issue。
   *
   * 冲突的**累积**由 TypeEnv 负责（同一字段只记一次），这里只负责
   * 翻译成人类可读的消息 —— 所以不会出现「同一冲突报两遍」。
   */
  function declare(field: string, t: FieldType): void {
    const conflict = env.declare(field, t);
    if (!conflict) return;
    issues.push(
      `字段 ${field} 的类型冲突：已有 ${fieldKindName(conflict.previous)}（${conflict.reason}），` +
        `又出现 ${fieldKindName(conflict.incoming)}`,
    );
  }
}

/** `from` 的 value 是不是「整块赋值」（不带点 → 可能是节点 id）。 */
function isBlockTarget(value: string): boolean {
  const v = value.trim();
  return v.length > 0 && !v.includes(".");
}

/** `output.text` → `text`；`text` → `text`。 */
/**
 * world 字段名 → 响应键。
 *
 * 两个前缀都算「输出」：
 *
 *   `output.text`  契约里的正式写法（output 节点 from 的 key）
 *   `__out.text`   `.flow` 的 lower 内部写法 —— 作者写 `output.text = ...`，
 *                  lower 重定向到 `__out.text`，再补一个 output 节点映射回去。
 *
 * 双下划线是**刻意的**：它是引擎实现细节，用户不该写，也不该有用户字段
 * 叫这个名字（避免撞名）。
 *
 * 后者必须也能查到契约类型，否则 assign 的 `__out.label = ...`
 * 会被判「目标没有类型」。
 */
function responseKeyOf(worldKey: string): string {
  if (worldKey.startsWith("output.")) return worldKey.slice("output.".length);
  if (worldKey.startsWith("__out.")) return worldKey.slice("__out.".length);
  return worldKey;
}

/** 按响应键查契约里的类型。 */
function outputTypeOf(contract: FlowContract, worldKey: string): FieldType | null {
  return contract.output[responseKeyOf(worldKey)] ?? null;
}

/**
 * 在类型表里解析一个字段路径（支持「根字段 + 下钻」）。
 *
 * 返回 null 表示字段不存在。
 */
export function resolveInTable(
  types: ReadonlyMap<string, FieldType>,
  rawField: string,
): FieldType | null {
  /*
   * `facts[0].title` → `facts.0.title`。
   *
   * 下标语法与点分路径在**类型层**是同一件事（都是「沿容器下钻」），
   * 所以入口处归一一次，后面只谈点分路径。
   */
  const field = normalizeIndexPath(rawField);

  /* 先试完整路径作为直接键（多数情况就是它） */
  const direct = types.get(field);
  if (direct) return direct;

  /* 否则按最长前缀找根字段，再下钻 */
  const parts = field.split(".");
  for (let i = parts.length - 1; i > 0; i--) {
    const prefix = parts.slice(0, i).join(".");
    const root = types.get(prefix);
    if (!root) continue;
    return typeAtPath(root, parts.slice(i).join("."));
  }
  return null;
}

/* ═══════════════ FieldType 层的比较 / 域 / 可空 ═══════════════ */

/**
 * 判断两个类型是否「同形」，**忽略 nullish**。
 *
 * 这是编译期「同一字段的多个生产者类型必须一致」用的比较。
 * 只忽略最外层的 nullish —— 内部字段的可空性是真实结构差异。
 */
export function sameShape(
  a: FieldType,
  b: FieldType,
  /**
   * 是否忽略**本层**的 nullish。
   *
   * 顶层调用时传 `true`（调用方通常已用 `ignoreNullishField` 剥过一层，
   * 或明确表示「可空 vs 非空」不算差异）；
   * **递归到子字段时传 `false`** —— 内层的可空性是真实的结构差异：
   *
   *     { a: str }  与  { a: str? }  是不同的类型（前者保证有值）
   *
   * 早期实现一律忽略 nullish，导致这两种被误判为同形。
   */
  ignoreNullishHere = true,
): boolean {
  if (a.kind !== b.kind) return false;
  if (!ignoreNullishHere && (a.nullish === true) !== (b.nullish === true)) return false;
  switch (a.kind) {
    case "str":
    case "int":
    case "float":
    case "bool":
      return true;
    case "enum": {
      const bb = b as Extract<FieldType, { kind: "enum" }>;
      return (
        a.values.length === bb.values.length &&
        a.values.every((v) => bb.values.includes(v))
      );
    }
    case "array":
      return sameShape(a.items, (b as Extract<FieldType, { kind: "array" }>).items, false);
    case "object": {
      const bb = b as Extract<FieldType, { kind: "object" }>;
      const ak = Object.keys(a.fields);
      const bk = Object.keys(bb.fields);
      if (ak.length !== bk.length) return false;
      return ak.every((k) => {
        const av = a.fields[k];
        const bv = bb.fields[k];
        return av !== undefined && bv !== undefined && sameShape(av, bv, false);
      });
    }
  }
}

/** 去掉最外层的 nullish（用于「可空 vs 非空」宽容比对）。 */
export function ignoreNullishField(t: FieldType): FieldType {
  if (t.nullish !== true) return t;
  const { nullish: _drop, ...rest } = t;
  return rest as FieldType;
}

/**
 * FieldType 的规范字符串（用于报错信息与类型一致性比较）。
 *
 * 序列化成稳定的 JSON 形状，去掉 description（纯注释）。
 */
export function canonicalField(t: FieldType): string {
  return JSON.stringify(canonicalize(t));
}

function canonicalize(t: FieldType): unknown {
  const drop = (o: Record<string, unknown>) => {
    delete o["description"];
    return o;
  };
  switch (t.kind) {
    case "str":
    case "int":
    case "float":
    case "bool":
      return drop({ kind: t.kind, ...(t.nullish ? { nullish: true } : {}) });
    case "enum":
      return drop({
        kind: "enum",
        values: [...t.values].sort(),
        ...(t.nullish ? { nullish: true } : {}),
      });
    case "array":
      return drop({
        kind: "array",
        items: canonicalize(t.items),
        ...(t.nullish ? { nullish: true } : {}),
      });
    case "object": {
      const fields: Record<string, unknown> = {};
      for (const k of Object.keys(t.fields).sort()) {
        fields[k] = canonicalize(t.fields[k]!);
      }
      return drop({
        kind: "object",
        fields,
        ...(t.nullish ? { nullish: true } : {}),
      });
    }
  }
}

/** 类型的可读名（`str` / `array<str>` / `{a,b}` …）。 */
export function fieldKindName(t: FieldType): string {
  switch (t.kind) {
    case "str":
      return "str";
    case "int":
      return "int";
    case "float":
      return "float";
    case "bool":
      return "bool";
    case "enum":
      return `enum(${t.values.join("|")})`;
    case "array":
      return `array<${fieldKindName(t.items)}>`;
    case "object":
      return `{${Object.keys(t.fields)
        .sort()
        .map((k) => `${k}: ${fieldKindName(t.fields[k]!)}`)
        .join(", ")}}`;
  }
}
