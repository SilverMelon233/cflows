/**
 * **多文件 AST 位置回填**：把 AST 里每个 `Pos` 的「内联拼接行号」还原成
 * 「原文件 + 原文件行号」，并补上 `file`。
 *
 * ## 为什么这样做（而不是重写 parser 吃多文件）
 *
 * 多文件包在装配时被 `use` 展开成一份单文件源码（prompt 文件变成
 * `prompt.x = prompt '''...'''` 语句 —— 这是 prompt 节点锚定的前提）。
 * 展开过程记录了 `origins`：每个**合并后行号** → `{file, 原行号}`。
 * 解析后，用这张表把 AST 的 `Pos` 全部回填即可 —— AST 里每个节点都
 * 知道自己来自哪个文件哪一行，报错也因此能指回原文件。
 *
 * 列号在同文件内不变（use 展开只挪行、不改行内内容），所以 `column`
 * 保持原值。
 *
 * 这样既得到了「多文件 aware 的 AST」，又不用重写 chevrotain 语法和
 * lower —— 语义零变化，只是位置信息更准。
 */

import type { Pos } from "./ast.js";
import type { LineOrigin } from "./preprocess.js";
import { originOf } from "./preprocess.js";

/** 判断一个对象是否是 `Pos`（同时有 number 的 line 和 column）。 */
function isPos(v: unknown): v is Pos {
  return (
    typeof v === "object" &&
    v !== null &&
    typeof (v as { line?: unknown }).line === "number" &&
    typeof (v as { column?: unknown }).column === "number"
  );
}

/**
 * 递归回填一个 AST 树里所有 `Pos` 的 file/line。
 *
 * 返回**新对象**（不改原 AST），保证纯函数语义。任意深度、任意数组/对象
 * 结构都能覆盖，未来 AST 加新节点也不用改这里。
 */
export function stampOrigins<T>(node: T, origins: readonly LineOrigin[]): T {
  const seen = new WeakMap<object, unknown>();

  const walk = (v: unknown): unknown => {
    if (v === null || typeof v !== "object") return v;

    /* 防循环引用（AST 一般无环，但防御） */
    const cached = seen.get(v as object);
    if (cached !== undefined) return cached;

    if (isPos(v)) {
      /*
       * 已经是带 file 的位置（比如重复回填）就不再动，避免二次映射。
       */
      if ((v as { file?: unknown }).file !== undefined) return v;
      const o = originOf(origins, v.line);
      const next: Pos = {
        ...v,
        line: o.line,
        file: o.file,
      };
      seen.set(v as object, next);
      return next;
    }

    if (Array.isArray(v)) {
      const arr = v.map((x) => walk(x));
      seen.set(v as object, arr);
      return arr;
    }

    const out: Record<string, unknown> = {};
    seen.set(v as object, out);
    for (const [k, val] of Object.entries(v as Record<string, unknown>)) {
      out[k] = walk(val);
    }
    return out;
  };

  return walk(node) as T;
}
