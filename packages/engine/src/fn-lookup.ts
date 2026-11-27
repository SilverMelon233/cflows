/**
 * 查函数声明的**低层入口**（供 `materialize` 的默认 resolver 用）。
 *
 * 单独一个文件是为了打断循环依赖：
 *
 *     materialize → fn-lookup → fn-registry
 *     fn-registry → compile（只为 NodeFailure 类型，type-only）
 *
 * 如果把 `fn-registry` 直接 import 进 `materialize`，而 `fn-registry`
 * 又 import `compile`、`compile` import `materialize` —— 形成环。
 * 这里只做一次「转调」，环就被打断了。
 */

import { getFunction } from "./fn-registry.js";

export function lookupFunction(
  name: string,
): { readonly outputs: Readonly<Record<string, unknown>> } | undefined {
  return getFunction(name);
}
