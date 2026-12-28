/**
 * `@silvermelon233/cflows-engine/spec` —— **不含 z3 的轻量入口**。
 *
 * ## 为什么需要这个子路径
 *
 * 主入口（`@silvermelon233/cflows-engine`）re-export 了 `coverage.js`，而后者
 * 在模块加载时就会 eager 初始化 **z3-solver（39MB WASM）**。
 *
 * 但 `dsl` 包只用到 engine 的几样东西：函数注册表查询（`getFunction` /
 * `listFunctions`）与 zod→FieldType 转换（`toField`）。把它们挂到主入口，
 * 意味着**任何 import dsl 的前端/编辑器都会被拖进 z3 WASM** —— 这也是为什么
 * 编辑器实时校验不得不走 HTTP 接口。
 *
 * 所以把「无 z3 的规格查询」单独成子路径：只导出注册表 + toField，
 * 不 import `coverage.js` / `verify.js`。dsl 从这里取东西，依赖图里就不含 z3。
 *
 * ## 注意
 *
 * 这里绝不 re-export `coverage.js` / `verify.js` —— 一旦加入，子路径就失去
 * 意义（又把 WASM 拉回来了）。
 */

export { toField } from "./compile.js";
export type { SchemaRef } from "./compile.js";
export * from "./functions.js";
