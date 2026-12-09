/**
 * 函数注册表 —— 宿主把自己的函数接进 cflows。
 *
 * ## cflows 不含任何具体函数
 *
 * 查知识库、查订单、调外部 API …… 都是业务。cflows 只规定**怎么接**：
 *
 * ```ts
 * import { defineFunction } from "@silvermelon233/cflows-engine";
 * import { z } from "zod";
 * import { ok } from "neverthrow";
 *
 * export const splitMessages = defineFunction({
 *   name: "text.split",
 *   label: "按空行拆分",
 *   description: "把一段文本按空行拆成多条消息",
 *   inputs: { text: z.string() },
 *   outputs: { messages: z.array(z.string()) },
 *   impl: async ({ text }) =>
 *     ok({ messages: String(text).split(/\\n{2,}/).filter(Boolean) }),
 * });
 * ```
 *
 * `defineFunction` 会**注册并返回原 spec**（保留精确类型），
 * 模块顶层调用即完成注册 —— 没有「定义一处、登记另一处」的漏配可能。
 */

import type { z } from "zod";
import { err, ok, type Result } from "neverthrow";

import type { NodeFailure } from "./compile.js";
import { claimOrThrow, type InvariantError } from "@silvermelon233/cflows-schema";

/** 一个函数的完整声明。 */
export interface FunctionSpec {
  /** 给人看的短名（编辑器里显示）。 */
  readonly label: string;
  /** 这个函数做什么（d.ts / 文档 / 编辑器提示）。 */
  readonly description: string;
  /** 入参声明：参数名 → zod schema。 */
  readonly inputs: z.ZodRawShape;
  /** 出参声明：输出键 → zod schema。 */
  readonly outputs: z.ZodRawShape;
  /** 具体实现。失败返回 `NodeFailure`（可重试 / 致命由它决定）。 */
  readonly impl: (
    input: Record<string, unknown>,
    ctx: unknown,
  ) => Promise<Result<Record<string, unknown>, NodeFailure>>;
}

/** 注册表里的一行：名字 + 声明。 */
export interface RegisteredFunction extends FunctionSpec {
  readonly name: string;
}

const registry = new Map<string, FunctionSpec>();

/**
 * 登记一个函数声明。
 *
 * **这是底层原语**；对外的注册接口是 `fn.ts` 的 `defineFunction`
 * （它带完整的 zod 类型推导，并会先校验入参/出参不含 any/unknown）。
 *
 * 直接调用本函数会跳过那些校验，一般不该用。
 *
 * @throws 重名时抛错。静默覆盖会让「源码看起来注册了 A、实际跑的是 B」，
 *         排查成本极高，所以在注册期直接炸。
 */
export function registerFunction(name: string, spec: FunctionSpec): void {
  if (registry.has(name)) {
    throw new Error(
      `函数 ${name} 重复注册 —— 检查是否有两个模块用了同一个名字`,
    );
  }
  /*
   * **全局名空间**：不能与内建函数 / helper / 变量重名。
   *
   * 早先三个注册表互不通信，于是 `defineFunction("len", …)` 会静默
   * 被内建覆盖（检查期和运行期都先查内建）。这种「注册了但永远不生效」
   * 必须在注册期拒掉。
   */
  claimOrThrow(name, "function");
  registry.set(name, spec);
  version += 1;
}

/** 注册表版本号：每次注册自增，供调用方做缓存失效。 */
let version = 0;

/** 当前注册表版本（变了说明有新增函数）。 */
export function functionRegistryVersion(): number {
  return version;
}

/* ══════════════ 查询 ══════════════ */

export function hasFunction(name: string): boolean {
  return registry.has(name);
}

/**
 * 查一个函数的声明（编译期推导输出类型时用）。
 *
 * 返回 `Result`：`Err` 表示这个名字没有注册。调用方在编译期把它转成
 * 「未注册的函数：xxx」这类诊断 —— 是**编译错误**，不是普通的「查不到」。
 *
 * 只想知道「有没有」时用 `hasFunction()`，别为了布尔判断解包 Result。
 */
export function getFunction(name: string): Result<FunctionSpec, InvariantError> {
  const spec = registry.get(name);
  return spec ? ok(spec) : err(`函数未注册：${name}`);
}

/** 全部函数（含名字）—— 编辑器清单、文档生成、调试用。 */
export function listFunctions(): RegisteredFunction[] {
  return [...registry.entries()]
    .map(([name, spec]) => ({ name, ...spec }))
    .sort((a, b) => a.name.localeCompare(b.name));
}

/** 只要名字（发布期校验「有没有引用不存在的函数」）。 */
export function functionNames(): string[] {
  return [...registry.keys()].sort();
}

/* ══════════════ 供编译期使用的 resolver ══════════════ */

/**
 * 函数声明的解析器（宿主注入）。
 *
 * 引擎内部不直接 import 注册表（那样等于引擎绑定「全局可变状态」，
 * 同一进程里想跑两套互不干扰的 flow 就做不到）。所以显式传入：
 *
 * ```ts
 * toDeclared(flow, { resolveFunction: functionResolver() });
 * ```
 */
export function functionResolver(): (name: string) => FunctionSpec | undefined {
  return (name) => registry.get(name);
}

/* ══════════════ 测试隔离 ══════════════ */

/** 清空注册表（**仅供测试**：隔离用例之间的注册副作用）。 */
export function clearFunctions(): void {
  registry.clear();
  version += 1;
}
