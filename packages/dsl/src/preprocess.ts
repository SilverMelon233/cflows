/**
 * `use` 预处理器 —— 编译期把多文件合并成一份等价的单文件源码。
 *
 * ## 为什么在 parser 之前做（而不是改 AST）
 *
 * `prompt` 正文在编译期要做三件依赖**正文内容**的事：
 *
 *   ① 模板语法解析（`${if}` / `${for}` 配平）
 *   ② 字段引用推导（`templateFieldRefs` → prompt 节点的 inputs）
 *   ③ helper 引用检查（模板里用了哪些 helper、参数类型）
 *
 * 所以「import 一个模板文件」必须在**编译期展开**，不能留到运行期读文件。
 * 展开后得到的是一份自包含源码，后续 parse → check → lower 完全不用改。
 *
 * ## 关键收益：存储层不变
 *
 * 合并发生在编译期，`StoredFlow` 仍然**自包含全部 prompt 正文**。
 * 于是：
 *
 *   - 发布快照天然冻结（不会因为有人改了模板文件而变）
 *   - engine 不需要额外查表（不引入「引擎依赖存储」）
 *   - 现有 flow 不改（没有 `use` 时行为完全不变）
 *
 * ## 语法
 *
 * ```text
 * use "prompts/planning_system.md" as planningSystem
 * use "macros/common.flow"
 * ```
 *
 * - `as <name>`：把文件内容绑定到一个名字，供 `prompt <name>` 使用
 * - 不带 `as`：直接把文件内容内联到当前位置（用于宏定义等纯语句）
 *
 * ## 行号映射
 *
 * 合并后行号会错位，报错必须指回**原始文件**。所以维护一张
 * `mergedLine → { file, line }` 的映射表。
 */

/** 一行源码的归属。 */
export interface LineOrigin {
  /** 源文件路径（入口文件用 `null`）。 */
  readonly file: string | null;
  /** 在该文件里的行号（1-based）。 */
  readonly line: number;
}

/** 展开结果。 */
export interface ExpandResult {
  /** 合并后的源码。 */
  readonly source: string;
  /** 合并后每一行（1-based，index 0 对应第 1 行）的归属。 */
  readonly origins: readonly LineOrigin[];
  readonly errors: readonly ExpandError[];
}

export interface ExpandError {
  readonly file: string | null;
  readonly line: number;
  readonly message: string;
}

/** 读文件的能力（由调用方注入 —— dsl 不直接碰 fs，便于浏览器/测试）。 */
export interface FileReader {
  /**
   * 读一个文件；返回 `null` 表示不存在。
   *
   * `spec` 是 `use` 里写的原始字符串（相对路径）。
   * `fromFile` 是发起 `use` 的文件路径，供实现方解析相对路径。
   */
  read(spec: string, fromFile: string | null): string | null;
}

export interface ExpandOptions {
  readonly reader: FileReader;
  /** 入口文件路径（用于报错与相对路径解析）。 */
  readonly entryFile?: string | null;
  /** 最大嵌套深度（防止循环 use 无限递归）。 */
  readonly maxDepth?: number;
}

/* ══════════════ 实现 ══════════════ */

/**
 * `use` 语句。
 *
 * 必须独占一行，且以行首开始（前后可有空白）：
 *
 *     use "a.md" as name
 *     use "a.flow"
 */
const USE_RE = /^[ \t]*use[ \t]+"([^"]+)"(?:[ \t]+as[ \t]+([A-Za-z_]\w*))?[ \t]*$/;

/**
 * 展开 `use`。
 *
 * 返回合并后的源码（可直接交给 `parseFlow`）+ 行号映射 + 错误。
 */
export function expandUse(source: string, opts: ExpandOptions): ExpandResult {
  const entry = opts.entryFile ?? null;
  const maxDepth = opts.maxDepth ?? 16;

  const lines: string[] = [];
  const origins: LineOrigin[] = [];
  const errors: ExpandError[] = [];
  /** 用过的输出名字（防重复绑定）。 */
  const bound = new Set<string>();

  /**
   * 展开一段源码。
   *
   * @param text     源码
   * @param file     它来自哪个文件（null = 入口）
   * @param depth    嵌套深度
   * @param stack    当前展开栈（检测循环 use）
   */
  const expand = (
    text: string,
    file: string | null,
    depth: number,
    stack: readonly string[],
  ): void => {
    const src = text.split("\n");

    for (let i = 0; i < src.length; i++) {
      const raw = src[i]!;
      const lineNo = i + 1;
      const m = USE_RE.exec(raw);

      if (!m) {
        lines.push(raw);
        origins.push({ file, line: lineNo });
        continue;
      }

      /* ── 是 use 语句 ── */
      const spec = m[1]!;
      const alias = m[2];

      if (depth >= maxDepth) {
        errors.push({
          file,
          line: lineNo,
          message: `use 嵌套超过 ${maxDepth} 层 —— 可能形成了循环引用`,
        });
        continue;
      }

      if (alias !== undefined) {
        if (bound.has(alias)) {
          errors.push({ file, line: lineNo, message: `use 的名字 "${alias}" 重复绑定` });
          continue;
        }
        bound.add(alias);
      }

      const content = opts.reader.read(spec, file);
      if (content === null) {
        errors.push({ file, line: lineNo, message: `use 的文件不存在：${spec}` });
        continue;
      }

      /* 循环检测：同一文件在展开栈里已经出现过 */
      const resolvedKey = spec;
      if (stack.includes(resolvedKey)) {
        errors.push({
          file,
          line: lineNo,
          message: `循环 use：${[...stack, resolvedKey].join(" → ")}`,
        });
        continue;
      }

      if (alias !== undefined) {
        /*
         * `use "x.md" as name` → 生成一个 prompt 变量：
         *
         *     prompt.name = prompt '''...文件内容...''';
         *
         * 这样调用方写 `system=prompt.name` 即可。
         *
         * 用 `prompt.` 前缀是因为名字空间已经这么约定（`prompt.xxx` 是
         * 模板变量的约定写法），且不会与普通字段冲突。
         */
        /*
         * 拼成 `prompt.X = prompt '''<文件内容>''';`
         *
         * **首行紧跟引号**，不能在 `'''` 后换行 —— 那会多出一个换行符，
         * 使渲染出的 prompt 与原文件不一致（实测差 2 字符，就是首尾各一个 \n）。
         */
        const contentLines = content.split("\n");

        /* 第一行拼在引号后面 */
        lines.push(`prompt.${alias} = prompt '''` + (contentLines[0] ?? ""));
        origins.push({ file: spec, line: 1 });

        /* 其余行原样，归到被引用文件的行号 */
        for (let k = 1; k < contentLines.length; k++) {
          lines.push(contentLines[k]!);
          origins.push({ file: spec, line: k + 1 });
        }

        /* 收尾引号接在最后一行后面（文件末尾若有换行，contentLines 末项为空串） */
        lines[lines.length - 1] = lines[lines.length - 1]! + "''';";
        continue;
      }

      /* 不带别名：直接内联（宏定义等纯语句） */
      expand(content, spec, depth + 1, [...stack, resolvedKey]);
    }
  };

  expand(source, entry, 0, []);

  return { source: lines.join("\n"), origins, errors };
}

/**
 * 把合并后的行号映射回原始位置。
 *
 * 报错时用：`parseFlow` 给出的是合并后行号，用户要看的是原文件行号。
 */
export function originOf(
  origins: readonly LineOrigin[],
  mergedLine: number,
): LineOrigin {
  const hit = origins[mergedLine - 1];
  return hit ?? { file: null, line: mergedLine };
}
