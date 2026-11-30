/**
 * **`.prompt-macros` 文件** —— 模板宏的唯一定义处。
 *
 * ## 为什么宏不是 `.flow` 语法的一部分
 *
 * 宏是**纯文本替换**：它不产生节点、不参与类型、不进 DAG。把它写成
 * `.flow` 的顶层语句（曾经的 `prompt_macro`）有两个问题：
 *
 *   ① 语法上混淆 —— `prompt_macro` 看起来像 flow 语句，围观者会以为它
 *      参与编译成节点，其实完全不在一条链路上
 *   ② 复用不了 —— `.flow` 是「一个场景的一份策略」，宏却经常被多个
 *      场景共用（比如渲染 facts）。塞进 `.flow` 就只能在文件内 `use`
 *
 * 所以宏有**自己的文件格式和扩展名**：`.prompt-macros`。
 *
 * ## 语法
 *
 * 与 `.flow` 里的模板正文完全一致（都是 `name(args) '''...'''` 的形状，
 * 但**不带关键字** —— 文件本身就是「宏的集合」，不需要每行再声明一次）：
 *
 * ```text
 * # 注释
 * factLines(facts) '''
 * ${for __f in facts}- [${__f.id}] ${__f.title}: ${__f.value}
 * ${endfor}
 * '''
 *
 * otherMacro(x) '''...'''
 * ```
 *
 * ## 为什么不用 `.flow` 的 parser
 *
 * `.prompt-macros` 只有一种语句（宏定义），交给通用 parser 反而要处理
 * `assign` / `if` / `fail` 等用不上的规则，还得在 parser 里特判
 * 「这个文件不允许出现 xxx」。独立实现 40 行，边界清楚。
 *
 * 反过来，`.flow` 里**不再认识** `prompt_macro` —— 写了就是语法错误，
 * 错误信息直接告诉你去建 `.prompt-macros` 文件。
 */

/** 一个宏定义。 */
export interface MacroDef {
  readonly name: string;
  readonly params: readonly string[];
  /** 宏体（模板片段，可含 `${...}`）。 */
  readonly body: string;
}

export interface MacrosParseError {
  readonly line: number;
  readonly column: number;
  readonly message: string;
}

export interface MacrosParseResult {
  /** 解析出的宏（失败时为空数组）。 */
  readonly macros: readonly MacroDef[];
  readonly errors: readonly MacrosParseError[];
}

/** `name(a, b) '''` —— 宏定义的开头。 */
const HEAD_RE = /^[ \t]*([A-Za-z_]\w*)[ \t]*\(([^)]*)\)[ \t]*'''/;

/**
 * 解析 `.prompt-macros` 源码。
 *
 * ## 为什么自己扫行，不用 chevrotain
 *
 * 宏体是**三引号包住的任意文本**（可跨行、可含 `#`、可含中文标点）。
 * 用通用 lexer 会把宏体当成 code 切碎，反而要写一堆「恢复原文」的逻辑。
 * 这里只需要「找到 `'''` 开头、找到配对的 `'''` 结尾」两件事。
 *
 * ## 边界怎么算
 *
 * `'''` 在宏体里**不能转义** —— 与 `.flow` 的 prompt 正文同一约定。
 * 所以第一个 `'''` 之后的内容，下一个 `'''` 就是结尾。
 * 这带来一个限制：宏体里不能出现 `'''`。对提示词片段来说够用，
 * 而且规则简单到不需要解释。
 */
export function parseMacros(source: string): MacrosParseResult {
  const macros: MacroDef[] = [];
  const errors: MacrosParseError[] = [];

  const lines = source.split("\n");
  let i = 0;

  while (i < lines.length) {
    const raw = lines[i]!;
    const lineNo = i + 1;

    /* 空行与整行注释直接跳过 */
    const trimmed = raw.trim();
    if (trimmed === "" || trimmed.startsWith("#")) {
      i++;
      continue;
    }

    const m = HEAD_RE.exec(raw);
    if (!m) {
      errors.push({
        line: lineNo,
        column: 1,
        message:
          `这里应当是宏定义（形如 \`name(args) '''...'''\`）。` +
          `.prompt-macros 文件里只有宏定义，不能写 flow 语句。`,
      });
      i++;
      continue;
    }

    const name = m[1]!;
    const params = m[2]!
      .split(",")
      .map((p) => p.trim())
      .filter((p) => p.length > 0);

    /* 参数名必须是裸标识符 —— 宏体靠 `${param}` 引用它们 */
    const badParam = params.find((p) => !/^[A-Za-z_]\w*$/.test(p));
    if (badParam !== undefined) {
      errors.push({
        line: lineNo,
        column: 1,
        message: `宏 ${name} 的参数 "${badParam}" 不是合法标识符`,
      });
      i++;
      continue;
    }
    if (new Set(params).size !== params.length) {
      errors.push({ line: lineNo, column: 1, message: `宏 ${name} 有重复的参数名` });
      i++;
      continue;
    }

    /*
     * 宏体的起点：`'''` 之后的第一个字符（**同一行内**）。
     * 不能在 `'''` 后换行 —— 那会多一个换行符，渲染结果与原意不符。
     */
    const bodyStartCol = raw.indexOf("'''") + 3;
    let body = raw.slice(bodyStartCol);
    let endLine = lineNo;

    /* 同一行就有收尾 `'''` 吗？ */
    const sameLineEnd = body.indexOf("'''");
    if (sameLineEnd >= 0) {
      body = body.slice(0, sameLineEnd);
      i++;
    } else {
      /* 跨行：一直读到下一个含 `'''` 的行 */
      const parts: string[] = [body];
      let j = i + 1;
      let closed = false;
      while (j < lines.length) {
        const cur = lines[j]!;
        const k = cur.indexOf("'''");
        if (k >= 0) {
          parts.push(cur.slice(0, k));
          endLine = j + 1;
          i = j + 1;
          closed = true;
          break;
        }
        parts.push(cur);
        j++;
      }
      if (!closed) {
        errors.push({
          line: lineNo,
          column: 1,
          message: `宏 ${name} 的正文没有闭合：找不到配对的 \`'''\``,
        });
        break;
      }
      body = parts.join("\n");
    }

    if (macros.some((x) => x.name === name)) {
      errors.push({ line: endLine, column: 1, message: `宏 ${name} 重复定义` });
      continue;
    }

    macros.push({ name, params, body });
  }

  return { macros, errors };
}

/**
 * 把一组宏序列化回 `.prompt-macros` 源码。
 *
 * 编辑器保存、以及「宏包导出」用。格式与 `parseMacros` 互为逆运算。
 */
export function emitMacros(macros: readonly MacroDef[]): string {
  return macros
    .map((m) => `${m.name}(${m.params.join(", ")}) '''${m.body}''';`)
    .join("\n\n")
    .concat("\n");
}