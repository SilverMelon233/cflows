/**
 * **内部不变量错误**（不是面向用户的诊断）。
 *
 * 很多底层纯函数（`emitFlow` / `exprToSource` / `stmtIO` / `getFunction`…）
 * 的 `Err` 只是一个「内部不变量被破坏」的消息串，调用方一律把它当文本
 * 使用（拼进报错、`unwrapOr(null)`、`{message}` 包装），**从不按类别分支**。
 *
 * 它和面向用户的 `Diagnostic` / `Failure`（带行列、可 i18n 分类）是两类
 * 东西 —— 所以用一个具名别名标注，避免签名字面上又是裸 `string`。
 *
 * 约定：`Result<T, InvariantError>` 的错误只用于「怎么会这样」的内部
 * 兜底，不直接展示给终端用户（用户看到的是上层转成的 Diagnostic）。
 */
export type InvariantError = string;
