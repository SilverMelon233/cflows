/**
 * `@silvermelon233/cflows-helpers`
 *
 * 模板 helper 的注册表：`defineHelper` 一次注册，全局可用。
 *
 * **只提供注册机制，不含任何具体 helper** —— 具体 helper（len / join /
 * 格式化日期…）属于业务或标准库，由使用方定义。
 */
export * from "./registry.js";
