/**
 * **`.flow` 主文件里禁止一切内联文本，且 `prompt` 命名空间只读。**
 *
 * ## 三条规则
 *
 *   ① `prompt` 命名空间**只读** —— 任何 `prompt.x = ...` 都禁止，
 *      哪怕右边只是另一个 prompt 变量。
 *
 *         ✗  prompt.x = prompt '''...'''
 *         ✗  prompt.x = prompt.y
 *         ✗  if cond: prompt.x = prompt.y
 *
 *   ② prompt 正文只能来自外部文件（`prompts/*.prompt`），由装配器生成
 *      `prompt.<文件名>` 变量。用户侧只用**普通变量**接收：
 *
 *         ✓  if cond: sys = prompt.sys_x
 *         ✓  output.text = llm.text(profile="main", system=sys)
 *
 *   ③ 宏正文只能来自 `<名字>.prompt-macros`，`.flow` 里不得定义宏：
 *
 *         ✗  helper x(a) '''...''';
 *         ✗  x(a) '''...''';
 *         ✗  prompt_macro x(a) '''...''';
 *
 * ## 为什么 `prompt` 命名空间必须只读
 *
 * 装配器要往 `prompt.<文件名>` 里塞文件内容。如果用户也能写 `prompt.x = ...`，
 * 两件事会打架：
 *
 *   · **覆盖**：用户写的 `prompt.sys` 正好和 `prompts/sys.prompt` 撞名时，
 *     后者被静默顶掉（或反过来），出错时完全看不出是哪边生效。
 *   · **伪造**：`prompt.x = prompt.y` 看起来像「引用文件」，实际是一条普通
 *     赋值 —— 读代码的人会以为它在改文件内容，而文件根本没变。
 *
 * 把命名空间划给装配器独占，`prompt.*` 就永远**等于**磁盘上的某个文件，
 * 一眼可查。
 *
 * ## 为什么扫描文本而不是 AST
 *
 * `use "x.prompt" as x` 展开后**也是** `prompt.x = prompt '''...'''` 的形态。
 * 在 AST 层看不出「这行是手写的还是 `use` 生成的」—— 前者该拦，后者是装配产物。
 *
 * 这个函数只扫**主文件原文**，`use` 的产物在它之后才拼进来，天然分开。
 */

/** 一条违规。 */
export interface InlineTextIssue {
  /** 行号（1 起）。 */
  readonly line: number;
  readonly message: string;
}

/**
 * `prompt.X = ...` 的判定（含 `if cond: ` 前缀），**无论右侧是什么**。
 *
 * 只看「左侧是不是 `prompt.` 下的赋值」。右侧是不是字面量、是不是另一个
 * prompt 变量都不影响结论 —— 命名空间整个归装配器，用户一个字节都不该写。
 *
 * 注意：`prompt.x` 作为**右值**（`sys = prompt.x`、`llm.text(system=prompt.x)`）
 * 完全允许，那是读取，正是唯一推荐的用法。
 */
const PROMPT_WRITE = /^[ \t]*(?:if\b.+?:\s*)?prompt\.[A-Za-z_]\w*\s*=[^=]/;

/**
 * 宏定义的行首形态：`helper name(args) '''` 或 `name(args) '''`。
 *
 * `.flow` 里一律不允许 —— 宏只属于 `<name>.prompt-macros`。
 * 旧语法的 `prompt_macro name(args) '''` 也一并拦下，避免老数据混进来。
 */
const INLINE_MACRO = /^[ \t]*(?:helper\s+[A-Za-z_]\w*|[A-Za-z_]\w*)\s*\([^)]*\)\s*'''/;

/** 旧语法显式标记，单独识别以便给出迁移提示。 */
const LEGACY_MACRO = /^[ \t]*prompt_macro\s+([A-Za-z_]\w*)\s*\(([^)]*)\)/;

/**
 * 扫一遍 `.flow` 原文，返回所有违规。
 *
 * 只做**行首判定**，不解析正文 —— 违规行本身已经足够定位，正文怎么跨行
 * 不影响「这里不该有正文 / 这里不该有赋值」这个结论。
 */
export function findInlineText(source: string): readonly InlineTextIssue[] {
  const issues: InlineTextIssue[] = [];

  for (const [i, line] of source.split("\n").entries()) {
    const legacy = LEGACY_MACRO.exec(line);
    if (legacy) {
      issues.push({
        line: i + 1,
        message:
          `不在 .flow 里定义宏：prompt_macro ${legacy[1]}(${legacy[2]}) —— ` +
          `把宏移到 <名字>.prompt-macros，写法是 \`${legacy[1]}(${legacy[2]}) '''...''';\``,
      });
      continue;
    }

    if (INLINE_MACRO.test(line)) {
      issues.push({
        line: i + 1,
        message:
          "内联宏已禁止：宏只能定义在 <名字>.prompt-macros 文件里，" +
          "写法是 `名字(参数) '''...'''`，.flow 里直接调用即可。",
      });
      continue;
    }

    if (PROMPT_WRITE.test(line)) {
      issues.push({
        line: i + 1,
        message:
          "prompt 命名空间只读：prompt.* 全部由 prompts/<名字>.prompt 文件生成，" +
          ".flow 里不允许给 prompt.x 赋值。改用普通变量接收 —— " +
          "`if cond: p = prompt.<名字>`，再把 p 传给 llm。",
      });
    }
  }

  return issues;
}
