import { z } from "zod";
import { ok, type Result } from "neverthrow";

import type { NodeFailure } from "./compile.js";
import type { Cond } from "@silvermelon233/cflows-schema";
import type { FunctionNode } from "./nodes.js";
import {
  registerFunction,
  getFunction,
  type FunctionSpec,
} from "./fn-registry.js";

export interface TypedFunction<In extends z.ZodRawShape, Out extends z.ZodRawShape> {
  readonly name: string;
  readonly label: string;
  readonly description: string;
  readonly inputs: In;
  readonly outputs: Out;
  readonly impl: (
    input: z.infer<z.ZodObject<In>>,
    ctx: unknown,
  ) => Promise<Result<z.infer<z.ZodObject<Out>>, NodeFailure>>;
}

export type FnInput<F> = F extends TypedFunction<infer In, z.ZodRawShape>
  ? z.infer<z.ZodObject<In>>
  : never;

export type FnOutput<F> = F extends TypedFunction<z.ZodRawShape, infer Out>
  ? z.infer<z.ZodObject<Out>>
  : never;

export type FnInputKeys<F> = F extends TypedFunction<infer In, z.ZodRawShape> ? keyof In & string : never;

export type OptionalKeys<S extends z.ZodRawShape> = {
  [K in keyof S]: S[K] extends { _zod: { optin: infer O } }
    ? O extends undefined
      ? never
      : K
    : never;
}[keyof S];

export type ExactMap<K extends string> = Record<K, string>;

export type RequiredMap<S extends z.ZodRawShape> = Record<
  Exclude<keyof S & string, OptionalKeys<S> & string>,
  string
>;

export type FnOutputKeys<F> = F extends TypedFunction<z.ZodRawShape, infer Out>
  ? keyof Out & string
  : never;

const FORBIDDEN = new Set(["unknown", "any"]);

export function findLooselyTyped(
  shape: z.ZodRawShape,
  where: string,
): string[] {
  const out: string[] = [];

  const walk = (schema: unknown, path: string): void => {
    if (!schema || typeof schema !== "object") return;
    const s = schema as {
      _zod?: { def?: { type?: string; innerType?: unknown; element?: unknown; shape?: Record<string, unknown> } };
    };
    const def = s._zod?.def;
    if (!def) return;

    if (def.type === "optional" || def.type === "nullable" || def.type === "default") {
      walk(def.innerType, path);
      return;
    }
    if (def.type === "array") {
      walk(def.element, `${path}[]`);
      return;
    }
    if (def.type === "object") {
      for (const [k, v] of Object.entries(def.shape ?? {})) walk(v, `${path}.${k}`);
      return;
    }
    if (FORBIDDEN.has(def.type ?? "")) {
      out.push(`${where} 的字段 ${path} 是 ${def.type} —— 第一版不允许 unknown/any，请声明具体类型`);
    }
  };

  for (const [k, v] of Object.entries(shape)) walk(v, k);
  return out;
}

function assertStrict(shape: z.ZodRawShape, where: string): void {
  const problems = findLooselyTyped(shape, where);
  if (problems.length > 0) {
    throw new Error(problems.join("\n"));
  }
}

export function defineFunction<In extends z.ZodRawShape, Out extends z.ZodRawShape>(spec: {
  name: string;
  label: string;
  description: string;
  inputs: In;
  outputs: Out;
  impl: (
    input: z.infer<z.ZodObject<In>>,
    ctx: unknown,
  ) => Promise<Result<z.infer<z.ZodObject<Out>>, NodeFailure>>;
}): TypedFunction<In, Out> {
  assertStrict(spec.inputs, `函数 ${spec.name} 的入参`);
  assertStrict(spec.outputs, `函数 ${spec.name} 的出参`);

  const fn: TypedFunction<In, Out> = spec;

  /*
   * 重名直接抛错，**不能静默跳过**。
   *
   * 之前是 `if (!getFunction(...))` —— 已存在就跳过。但那样会出现
   * 「registry 里是 A、导出的变量是 B」的分裂：YAML 按名字调用走 registry，
   * 代码按对象调用（fnNode）走变量，同名两个函数执行不同实现。
   *
   * 这是注册期错误，进程不该带着它继续跑。`registerFunction` 本身就会
   * throw，这里不要再包一层 if 把它吞掉。
   */
  registerFunction(spec.name, {
    label: spec.label,
    description: spec.description,
    inputs: spec.inputs,
    outputs: spec.outputs,
    impl: spec.impl as unknown as FunctionSpec["impl"],
  });

  return fn;
}

export function fnNode<In extends z.ZodRawShape, Out extends z.ZodRawShape>(opts: {
  id: string;
  label?: string;
  fn: TypedFunction<In, Out>;
  from: RequiredMap<In> & Partial<Record<OptionalKeys<In> & string, string>>;
  out: RequiredMap<Out> & Partial<Record<OptionalKeys<Out> & string, string>>;
  when?: Cond;
  extraReads?: Record<string, z.ZodType>;
}): FunctionNode<unknown> & { __fn: TypedFunction<In, Out> } {
  const { fn } = opts;

  const fnIn = fn.inputs as unknown as Record<string, z.ZodType>;
  const fnOut = fn.outputs as unknown as Record<string, z.ZodType>;

  const inputs: Record<string, z.ZodType> = { ...(opts.extraReads ?? {}) };
  for (const [param, field] of Object.entries(opts.from as Record<string, string | undefined>)) {
    if (field === undefined) continue;
    const schema = fnIn[param];
    if (!schema) {
      throw new Error(`fnNode(${opts.id}): 函数 ${fn.name} 没有参数 ${param}`);
    }
    inputs[field] = schema;
  }

  const outputs: Record<string, z.ZodType> = {};
  for (const [key, field] of Object.entries(opts.out as Record<string, string>)) {
    const schema = fnOut[key];
    if (!schema) {
      throw new Error(`fnNode(${opts.id}): 函数 ${fn.name} 没有输出 ${key}`);
    }
    outputs[field] = schema;
  }

  if (opts.extraReads) {
    assertStrict(opts.extraReads, `节点 ${opts.id} 的 extraReads`);
  }

  const problems = checkFnMapping({
    id: opts.id,
    fn: fn.name,
    from: opts.from as Record<string, string>,
    to: opts.out as Record<string, string>,
  });
  if (problems.length > 0) {
    throw new Error(problems.join("\n"));
  }

  const node: FunctionNode<unknown> = {
    kind: "function",
    id: opts.id,
    ...(opts.label ? { name: opts.label } : {}),
    inputs,
    outputs,
    fn: fn.name,
    from: opts.from as Record<string, string>,
    ...(opts.out ? { to: opts.out as Record<string, string> } : {}),
    ...(opts.when ? { when: opts.when } : {}),
  };

  return Object.assign(node, { __fn: fn });
}

export function checkFnMapping(
  node: { id: string; fn?: string; from?: Record<string, string>; to?: Record<string, string> },
): string[] {
  if (!node.fn) return [];
  const specR = getFunction(node.fn);
  if (specR.isErr()) return [`节点 ${node.id} 引用的函数 ${node.fn} 未注册`];
  const spec = specR.value;

  const problems: string[] = [];
  const needIn = Object.keys(spec.inputs);
  const gotIn = Object.keys(node.from ?? {});

  for (const k of needIn) {
    if (gotIn.includes(k)) continue;
    const schema = spec.inputs[k] as unknown as { _zod?: { optin?: unknown } };
    const isOptional = schema._zod?.optin !== undefined;
    if (!isOptional) problems.push(`节点 ${node.id} 缺少入参映射 ${k}`);
  }
  for (const k of gotIn) {
    if (!needIn.includes(k)) problems.push(`节点 ${node.id} 映射了不存在的入参 ${k}`);
  }

  const needOut = Object.keys(spec.outputs);
  const gotOut = Object.keys(node.to ?? {});
  for (const k of needOut) {
    if (!gotOut.includes(k)) problems.push(`节点 ${node.id} 缺少输出映射 ${k}`);
  }
  for (const k of gotOut) {
    if (!needOut.includes(k)) problems.push(`节点 ${node.id} 映射了不存在的输出 ${k}`);
  }

  return problems;
}

export function validateFnOutput<F extends TypedFunction<z.ZodRawShape, z.ZodRawShape>>(
  fn: F,
  value: unknown,
): { ok: boolean; error?: string } {
  const r = z.object(fn.outputs).safeParse(value);
  return r.success ? { ok: true } : { ok: false, error: r.error.message };
}

void ok;