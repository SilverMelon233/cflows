/**
 * `use` 预处理器的 **Node 实现**。
 *
 * 单独一个模块，**不进 dsl 包的入口导出** —— 浏览器产物不会因为
 * 一个 `node:fs` 而打包失败。
 *
 * ## 为什么不用静态 `import ... from "node:fs"`
 *
 * dsl 的 tsconfig 不加载 `@types/node`（它要能在浏览器/Deno 里构建）。
 * 加上会让**整个包**都假设 Node 存在，与「dsl 跨环境」的定位冲突。
 *
 * ## 为什么也不在运行期 `require`
 *
 * ESM 环境没有全局 `require`（实测会抛错）。用 `createRequire` 又要
 * 一个 `import.meta.url` 基准，在 CJS 下不可用 —— 两种模块系统要写两套。
 *
 * ## 所以：**由调用方把 fs / path 传进来**
 *
 * 这是最笨也最可靠的办法：谁在 Node 里跑，谁就 `import { readFileSync }
 * from "node:fs"` 然后传进来。dsl 包本身一行 Node 代码都不碰。
 *
 * 本仓库（teacher-ai-assistant）已经这么做了，见 `flow-api.ts`。
 */

import type { FileReader } from "./preprocess.js";

/** `node:fs` 的最小接口。 */
export interface NodeFsLike {
  existsSync(p: string): boolean;
  readFileSync(p: string, enc: "utf8"): string;
}

/** `node:path` 的最小接口。 */
export interface NodePathLike {
  dirname(p: string): string;
  join(...parts: string[]): string;
  isAbsolute(p: string): boolean;
}

/**
 * 用调用方传入的 `fs` / `path` 构造一个 `FileReader`。
 *
 * ```ts
 * import { readFileSync, existsSync } from "node:fs";
 * import { dirname, join, isAbsolute } from "node:path";
 * import { nodeFileReader } from "@silvermelon233/cflows-dsl/preprocess-node";
 *
 * const reader = nodeFileReader(
 *   { existsSync, readFileSync },
 *   { dirname, join, isAbsolute },
 * );
 * ```
 */
export function nodeFileReader(fs: NodeFsLike, path: NodePathLike): FileReader {
  return {
    read(spec: string, fromFile: string | null): string | null {
      /*
       * 相对路径以「发起 use 的文件所在目录」为基准。
       * 入口文件（`fromFile === null`）的 spec 相对进程 cwd。
       */
      const full = path.isAbsolute(spec)
        ? spec
        : fromFile
          ? path.join(path.dirname(fromFile), spec)
          : spec;

      if (!fs.existsSync(full)) return null;
      try {
        return fs.readFileSync(full, "utf8");
      } catch {
        return null;
      }
    },
  };
}