import { z } from "zod";
import { safeJsonSchema } from "@silvermelon233/cflows-schema";

import type { DeclaredFlow } from "./define.js";
import type { AnyNode } from "./nodes.js";
import { fromJsonSchema, type FieldType } from "@silvermelon233/cflows-schema";
import type { StoredFlow, StoredNode } from "./store.js";

export interface ConversionNote {
  readonly nodeId: string;
  readonly kind: string;
  readonly message: string;
}

export function conversionNotes(): readonly ConversionNote[] {
  return lastNotes;
}

let lastNotes: ConversionNote[] = [];

export function toStoredShape(flow: DeclaredFlow<unknown>): StoredFlow {
  const warnings: string[] = [];
  const notes: ConversionNote[] = [];
  const nodes: StoredNode[] = [];

  for (const n of flow.nodes) {
    const stored = convertNode(n, warnings, notes);
    if (stored) nodes.push(stored);
  }
  lastNotes = notes;

  const outputs: Record<string, FieldType> = {};
  for (const n of flow.nodes) {
    if (n.kind !== "output") continue;
    for (const [k, schema] of Object.entries(n.outputs)) {
      const t = fromJsonSchema(toJsonSchemaOrUndefined(schema as z.ZodType));
      if (t) outputs[k] = t;
    }
  }

  return {
    name: flow.id,
    description: [
      flow.description ?? "",
      warnings.length > 0 ? `（只读展示，${warnings.length} 处需在编辑器里重新绑定）` : "",
    ]
      .filter(Boolean)
      .join(" "),
    inputs: Object.fromEntries(
      Object.entries(flow.seeds ?? {})
        .map(([k, s]) => [k, fromJsonSchema(toJsonSchemaOrUndefined(s as z.ZodType))] as const)
        .filter((e): e is readonly [string, FieldType] => e[1] !== null),
    ),
    outputs,
    nodes,
    updatedAt: 0,
  };
}

function convertNode(
  n: AnyNode<unknown>,
  warnings: string[],
  notes: ConversionNote[],
): StoredNode | null {
  const base = {
    id: n.id,
    ...(n.name ? { label: n.name } : {}),
    ...("when" in n && n.when ? { when: n.when } : {}),
  };

  const inputKeys = Object.keys(n.inputs);

  switch (n.kind) {
    case "request":
      return {
        kind: "request",
        ...base,
        from: n.from,
      };

    case "function":
      if (n.fn) {
        /*
         * function 的 reads/writes 现在自动推导：
         *   reads  ← bind 的 value（+ 额外依赖）+ when 字段
         *   writes ← <节点id>.<输出键> 或 outBind
         *
         * 这里只需要保存「函数没消费、但要等它产出」的那些字段。
         */
        const fromValues = new Set(Object.values(n.from ?? {}));
        const extra = inputKeys.filter((k) => !fromValues.has(k));
        return {
          kind: "function",
          ...base,
          fn: n.fn,
          from: n.from ?? {},
          ...(extra.length > 0 ? { inputSchema: extra } : {}),
          ...(n.to ? { to: n.to } : {}),
        };
      }

      warnings.push(`节点 ${n.id} 是内联实现`);
      notes.push({
        nodeId: n.id,
        kind: "function",
        message: `这是内联实现，编辑器里需要选择一个已注册函数并重新做参数映射`,
      });
      return { kind: "function", ...base, fn: "__inline__", from: {} };

    case "prompt":
      /*
       * prompt 的输入不再手写 —— 由模板静态解析得出（materialize 里调
       * variableRefsIn）。这里只保留模板正文。
       */
      return {
        kind: "prompt",
        ...base,
        template: n.template,
      };

    case "llm": {
      /*
       * llm 的 writes 自动：text 模式写 <id>.text 或 outBind；
       * object 模式由 schema 决定字段。这里把 schema 还原出来。
       */
      const schema = n.schema
        ? convertFields(schemaFields(n.schema), warnings, n.id, "输出")
        : undefined;
      return {
        kind: "llm",
        ...base,
        mode: n.mode,
        from: {
          user_prompt: n.from.user_prompt,
          ...(n.from.system_prompt ? { system_prompt: n.from.system_prompt } : {}),
        },
        ...(schema ? { outputSchema: schema } : {}),
        slots: { profile: n.slots.profile },
      };
    }

    case "output":
      return { kind: "output", ...base, from: n.from };

    case "assign": {
      /*
       * 运行时把 from / literal 拆开存，编辑器里要还原成 `assign` 的
       * 「字段引用或字面量」写法：literal 的值包一层 `{ literal: ... }`，
       * 否则字符串字面量会被误读成字段引用。
       */
      const assign: Record<string, unknown> = {};
      for (const target of Object.keys(n.outputs)) {
        if (target in n.literal) {
          const v = n.literal[target];
          assign[target] = typeof v === "string" ? { literal: v } : v;
        } else if (target in n.from) {
          assign[target] = n.from[target];
        }
      }
      return { kind: "assign", ...base, assign: assign as never };
    }

    case "fail":
      return {
        kind: "fail",
        ...base,
        failure: n.failure,
        message: n.message,
        ...(n.detailFrom ? { detailFrom: n.detailFrom } : {}),
      };
  }
}

/** 从 zod object 取出它的字段表（llm object 模式的 schema）。 */
function schemaFields(schema: z.ZodType): Record<string, z.ZodType> {
  const def = (schema as { _zod?: { def?: { shape?: Record<string, z.ZodType> } } })._zod?.def;
  return def?.shape ?? {};
}

function convertFields(
  fields: Record<string, z.ZodType>,
  warnings: string[],
  nodeId: string,
  label: string,
): Record<string, FieldType> {
  const out: Record<string, FieldType> = {};
  for (const [k, schema] of Object.entries(fields)) {
    const t = fromJsonSchema(toJsonSchemaOrUndefined(schema as z.ZodType));
    if (t) out[k] = t;
    else warnings.push(`节点 ${nodeId} 的${label}字段 ${k} 类型无法在编辑器里表达`);
  }
  return out;
}

function toJsonSchemaOrUndefined(schema: z.ZodType): Record<string, unknown> | undefined {
  return safeJsonSchema(schema).unwrapOr(undefined as never);
}