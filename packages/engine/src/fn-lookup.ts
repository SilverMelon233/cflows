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
  /*
   * 这个接口的契约就是「返回 undefined 表示没注册」—— 调用方
   * （materialize 的 outputs 反推）把 undefined 当成「没有权威声明」，
   * 是正常的省略，不是错误。所以在这里把 Result 折回 undefined。
   */
  const r = getFunction(name);
  return r.isOk() ? r.value : undefined;
}
