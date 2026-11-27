/**
 * 函数注册表的对外入口。
 *
 * 注册用 `defineFunction`（带类型推导与严格校验）；
 * 查询用 `getFunction` / `listFunctions` / `functionNames`。
 */

export { defineFunction } from "./fn.js";
export {
  registerFunction,
  hasFunction,
  getFunction,
  listFunctions,
  functionNames,
  functionResolver,
  functionRegistryVersion,
  clearFunctions,
  type FunctionSpec,
  type RegisteredFunction,
} from "./fn-registry.js";
