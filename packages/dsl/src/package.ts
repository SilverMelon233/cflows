/**
 * **逻辑包（flow package）** —— 一份策略 = 一个目录，内含多类文件。
 *
 * ## 为什么需要它
 *
 * 一份 `.flow` 实际依赖三类东西：
 *
 *   ```
 *   scene_message_gen/
 *     ├── scene_message_gen.flow     ← 主文件（唯一入口，flow 语法）
 *     ├── scene_message_gen.prompt-macros  ← 宏（纯文本替换，只在 prompt 里生效）
 *     └── prompts/*.md               ← 提示词正文
 *   ```
 *
 * 早先这些靠手写 `use "prompts/x.md" as x` 显式挂进来。路径写错、漏写
 * `use`、目录改名 —— 都会变成运行期才发现的空内容。既然它们**总是
 * 一起出现**，就该由工具自动发现，而不是让人记。
 *
 * ## 自动挂载规则
 *
 * 给定一个包目录，按**约定**挂载（无需任何 `use`）：
 *
 *   ① 同名 `.prompt-macros`  `<flow名>.prompt-macros`  → 宏表
 *   ② 同名 `.flow`        `<flow名>.flow`        → 主文件（入口）
 *   ③ `prompts/*.prompt`  每个文件名 = 变量名     → `prompt.<stem>`
 *   ④ 其它 `*.prompt`     同上（包根目录下）      → `prompt.<stem>`
 *
 * ③④ 生成的是 `prompt.<stem>` 变量，与 `use "x.prompt" as stem` 效果完全一致 ——
 * 只是不用写 `use` 了。
 *
 * ## 显式 `use` 仍然可用
 *
 * 自动挂载不取代 `use`：`use "x.prompt" as 别的名字` 照常工作，用于
 * 「一个文件需要在不同 prompt 里以不同名字引用」的场景。两者可以混用。
 *
 * ## 为什么在 dsl 包里（而不是 server）
 *
 * 它只做**纯文本到纯文本**的转换（读文件 → 拼源码），不碰数据库、
 * 不碰 HTTP。放在 dsl 里，命令行、编辑器、服务端可以共用同一份实现。
 */

import { err, ok, type Result } from "neverthrow";
import { fatal, recoverable, type Failure } from "./failure.js";
import { expandUse, type ExpandError, type ExpandResult, type FileReader } from "./preprocess.js";
import type { MacroDef } from "./template-render.js";
import { parsePromptFns, parseFlow } from "./parser.js";
import type { PromptFnStmt, FlowFile } from "./ast.js";
import { stampOrigins } from "./stamp-origins.js";
import { findInlineText } from "./inline-text.js";

/** 包里的一个文件（路径相对于包根，用 `/` 分隔）。 */
export interface PackageFile {
  readonly path: string;
  readonly content: string;
}

/** 一个逻辑包。 */
export interface FlowPackage {
  /** flow 名（= 主文件名 = 包目录名）。 */
  readonly name: string;
  readonly files: readonly PackageFile[];
}

export interface AssembleError {
  /** 出错的文件路径；`null` 表示包级问题（如缺主文件）。 */
  readonly file: string | null;
  readonly line: number;
  readonly message: string;
}

export interface AssembleResult {
  /** 展开后的单文件源码（可直接交给 `parseFlow`）。 */
  readonly source: string;
  /** 行号 → 来源文件的映射（报错定位用）。 */
  readonly origins: ExpandResult["origins"];
  /** 已废弃：宏表恒为空（宏被 promptfn 取代）。 */
  readonly macros: readonly MacroDef[];
  /** 从 `<name>.promptfn` 解析出的 prompt 函数定义（顺序无关）。 */
  readonly promptFns: readonly PromptFnStmt[];
  readonly errors: readonly AssembleError[];
}

/** 从路径里取扩展名（不含点）。 */
function extOf(path: string): string {
  const i = path.lastIndexOf(".");
  return i < 0 ? "" : path.slice(i + 1);
}

/** 从路径里取文件名（去目录、去扩展名）。 */
function stemOf(path: string): string {
  const base = path.slice(path.lastIndexOf("/") + 1);
  const i = base.lastIndexOf(".");
  return i < 0 ? base : base.slice(0, i);
}

/**
 * 宏文件的扩展名：`.prompt-macros`。
 *
 * ## 为什么带 `prompt-` 前缀
 *
 * 宏**只在 prompt 模板里生效**（`${name(...)}`），不进 flow 语句、
 * 不产生节点。叫 `xxx.macros` 会让人以为它是 flow 层的通用宏 ——
 * 但它连 `.flow` 里的 `${}` 都用不了（那是模板语法）。
 *
 * 前缀把作用域写进名字：**prompt 的宏**。
 */
export const MACROS_EXT = "prompt-macros";

/** prompt 函数文件扩展名：`<flow名>.promptfn`。 */
export const PROMPTFNS_EXT = "promptfn";

/**
 * 把一个包装配成「展开后的单文件源码 + 宏表」。
 *
 * ## 步骤
 *
 *   ① 找主文件 `<name>.flow` —— 没有就报错（包必须有一个入口）
 *   ② 找 `<name>.prompt-macros` —— 有就解析成宏表
 *   ③ 把 `prompts/*.prompt` 等自动挂成 `prompt.<stem>`，插在主文件**开头**
 *   ④ 在主文件里执行显式 `use` 展开
 *
 * ③ 插在最前面而不是某处，是因为 `prompt.xxx` 的可见性与定义位置无关
 * （`.flow` 里 `prompt.a` 在任何语句处都可用），放前面最容易读。
 */
export function assemblePackage(pkg: FlowPackage): Result<AssembleResult, Failure<AssembleResult>> {
  const errors: AssembleError[] = [];

  const byPath = new Map(pkg.files.map((f) => [f.path, f.content]));

  /* ── ① 主文件 ── */
  const mainPath = `${pkg.name}.flow`;
  const main = byPath.get(mainPath);
  if (main === undefined) {
    return err(
      fatal([
        {
          file: null,
          line: 1,
          column: 1,
          message:
            `包里没有主文件 ${mainPath}。` +
            `一份 flow 包必须有一个与目录同名的 .flow 作为入口。`,
        },
      ]),
    );
  }

  /*
   * ── ② `.prompt-macros` 文件已废弃 ──
   *
   * 宏机制被 **promptfn（.flow 内定义的带类型函数）** 取代。
   * 若包内仍有 `.prompt-macros` 文件，报一条迁移错误，而不是静默忽略。
   */
  const macros: readonly MacroDef[] = [];
  const macrosPath = `${pkg.name}.${MACROS_EXT}`;
  if (byPath.has(macrosPath)) {
    errors.push({
      file: macrosPath,
      line: 1,
      message:
        ".prompt-macros 已废弃 —— 改用 .promptfn 文件里的 promptfn 定义（带类型）。",
    });
  }

  /* ── ②.5 `.promptfn` 文件：prompt 函数定义（顺序无关）── */
  let promptFns: readonly PromptFnStmt[] = [];
  const promptFnsPath = `${pkg.name}.${PROMPTFNS_EXT}`;
  const promptFnsSrc = byPath.get(promptFnsPath);
  if (promptFnsSrc !== undefined) {
    const parsed = parsePromptFns(promptFnsSrc);
    if (parsed.isErr()) {
      for (const e of parsed.error.diagnostics) {
        errors.push({ file: promptFnsPath, line: e.line, message: e.message });
      }
    } else {
      promptFns = parsed.value;
    }
  }

  /* ── ③ 自动挂载的 prompt 文件 ── */
  const autoLines: string[] = [];
  const autoNames = new Set<string>();

  for (const f of pkg.files) {
    if (f.path === mainPath || f.path === macrosPath) continue;
    /*
     * 只自动挂 `.prompt`。
     *
     * 为什么不用 `.md`：Markdown 是**文档格式**，与「这是一段提示词模板」
     * 无关。`.md` 会让读者以为它只是份说明文档；而且宿主里常有一堆
     * README.md —— 自动挂载会把它们误当成 prompt。专属扩展名让「这个
     * 目录里哪些文件会进 prompt」一眼可辨。
     */
    if (extOf(f.path) !== "prompt") continue;

    const stem = stemOf(f.path);
    if (autoNames.has(stem)) {
      errors.push({
        file: f.path,
        line: 1,
        message:
          `包里有多个文件都叫 "${stem}"（自动挂载成 prompt.${stem} 会冲突）。` +
          `请改名，或用显式 \`use "path" as 别名\`。`,
      });
      continue;
    }
    autoNames.add(stem);
    autoLines.push(`use "${f.path}" as ${stem}`);
  }

  /*
   * **禁止主文件里出现任何内联文本**（prompt 正文、宏定义）。
   *
   * 判据与报错文案都在 `findInlineText` 里 —— 单文件编译（没有包）走的是
   * 同一个函数，两边规则必须一致，不能一处拦一处放。
   *
   * 放在装配层而不是 checker：`use "x.prompt" as x` 展开后**也是**
   * `prompt.x = prompt '''...'''` 的形态，checker 在 AST 层分不清
   * 「手写」与「装配产物」。这里只扫主文件原文，天然分得清。
   */
  for (const issue of findInlineText(main)) {
    errors.push({ file: mainPath, line: issue.line, message: issue.message });
  }

  /*
   * 自动挂载的 `use` 拼在主文件**前面**。
   *
   * 它们走的是同一条 `expandUse` 通道 —— 与用户手写的 `use` 完全等价，
   * 不引入第二套展开逻辑。
   */
  const merged = [...autoLines, main].join("\n");

  /*
   * 虚拟 reader：包内文件优先，找不到再交给调用方（若有）。
   * 路径按「包根相对」处理 —— 包是封闭的，不允许随意读包外文件。
   */
  const reader: FileReader = {
    read(spec: string): string | null {
      const clean = spec.replace(/^\.\//, "");
      return byPath.get(clean) ?? null;
    },
  };

  const expanded = expandUse(merged, { reader, entryFile: mainPath });

  /*
   * 自动挂载的 `use` 行被拼在主文件**前面**，于是 `expandUse` 记录的主文件
   * 行号是「合并后的行号」= `autoLines.length + 主文件真实行号`。这里减回去，
   * 让主文件的行号始终是用户看到的原行号（多文件 AST 回填才能准）。
   * 被引用文件的行号在 `expandUse` 里已经按各自文件记，不需要调整。
   */
  const mainOffset = autoLines.length;
  const fixMainLine = (file: string | null, line: number): number =>
    file === mainPath && line > mainOffset ? line - mainOffset : line;
  const origins = expanded.origins.map((o) => ({
    file: o.file,
    line: fixMainLine(o.file, o.line),
  }));

  for (const e of expanded.errors) {
    /*
     * 自动挂载那几行是工具生成的，报错要落回**真实的 md 文件**，
     * 而不是让用户看到一个凭空出现的 `use` 行。
     */
    if (e.file === mainPath && e.line <= autoLines.length) {
      const idx = e.line - 1;
      const src = autoLines[idx] ?? "";
      const target = /^use "([^"]+)"/.exec(src)?.[1] ?? null;
      errors.push({ file: target, line: 1, message: e.message });
    } else {
      errors.push({ file: e.file, line: fixMainLine(e.file, e.line), message: e.message });
    }
  }

  const result = { source: expanded.source, origins, macros, promptFns, errors };
  return errors.length > 0 ? err(recoverable(errors, result)) : ok(result);
}

/* `ExpandError` 目前只用于类型对齐，避免「解构了却没用」的告警 */
export type { ExpandError };

/**
 * **一步到位**：装配多文件包 → 解析 → 把 AST/错误的位置回填成「原文件+行」。
 *
 * 这是宿主应当调用的入口（替代「assemblePackage + parseFlow + 手动 originOf」）。
 * 返回的 AST 里每个 `Pos` 都带 `file` 和原文件行号；errors 也已回填。
 *
 * - 装配失败（如缺主文件）→ fatal
 * - 解析失败 → recoverable，diagnostics 已带原文件位置
 */
export interface PackageParseResult {
  /** 解析出的 AST（Pos 已回填 file/原行号）；解析失败为 null。 */
  readonly file: FlowFile | null;
  /** 展开后的单文件源码（调试/回退用）。 */
  readonly source: string;
  readonly macros: readonly MacroDef[];
  readonly promptFns: readonly PromptFnStmt[];
  /** 装配 + 解析的全部错误（line/file 已是原文件位置）。 */
  readonly errors: readonly AssembleError[];
}

export function parsePackage(pkg: FlowPackage): Result<PackageParseResult, Failure<PackageParseResult>> {
  const asm = assemblePackage(pkg);
  /* 装配失败：把 partial（若有）收进 PackageParseResult，classified 一起带回 */
  if (asm.isErr()) {
    const partial = asm.error.severity === "recoverable" ? asm.error.partial : null;
    const assembled: PackageParseResult = {
      file: null,
      source: partial?.source ?? "",
      macros: partial?.macros ?? [],
      promptFns: partial?.promptFns ?? [],
      errors: [
        ...(partial?.errors ?? []),
        ...asm.error.diagnostics.map((d) => ({ file: d.file ?? null, line: d.line, message: d.message })),
      ],
    };
    return err(
      asm.error.severity === "fatal" ? fatal(assembled.errors) : recoverable(assembled.errors, assembled),
    );
  }

  const a = asm.value;
  const parsed = parseFlow(a.source);
  const parseErrors: AssembleError[] = parsed.isErr()
    ? parsed.error.diagnostics.map((d) => {
        const o = a.origins[d.line - 1] ?? { file: null, line: d.line };
        return { file: o.file, line: o.line, message: d.message };
      })
    : [];

  const result: PackageParseResult = {
    file: parsed.isOk() ? stampOrigins(parsed.value, a.origins) : null,
    source: a.source,
    macros: a.macros,
    promptFns: a.promptFns,
    errors: [...a.errors, ...parseErrors],
  };

  const hasErr = result.errors.length > 0 || result.file === null;
  if (!hasErr) return ok(result);
  return err(recoverable(result.errors, result));
}
