/**
 * **flow 包内文件类型判断**（纯函数，给编辑器/编排器分标签用）。
 *
 * 一份 flow 包由多类文件组成：
 *
 *   <name>.flow           主文件（入口）
 *   <name>.promptfn       prompt 函数定义
 *   <name>.prompt-macros  旧宏定义（已废弃）
 *   prompts/*.prompt      提示词正文
 */

/** 是否主文件 `.flow`。 */
export function isFlowFile(path: string): boolean {
  return /\.flow$/i.test(path);
}

/** 是否 prompt 正文 `.prompt`。 */
export function isPromptFile(path: string): boolean {
  return /\.prompt$/i.test(path);
}

/** 是否 prompt 函数定义 `.promptfn`。 */
export function isPromptFnFile(path: string): boolean {
  return /\.promptfn$/i.test(path);
}

/** 是否旧宏定义 `.prompt-macros`（已废弃）。 */
export function isPromptMacrosFile(path: string): boolean {
  return /\.prompt-macros$/i.test(path);
}

/** 包的「主文件」路径（第一个 `.flow`），没有返回 null。 */
export function mainFlowPath(paths: readonly string[]): string | null {
  return paths.find(isFlowFile) ?? null;
}
