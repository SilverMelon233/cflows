/**
 * 类型检查器的**纯辅助函数**（从 `checker.ts` 抽出）。
 *
 * 这些函数不依赖 `Checker` 实例的内部状态，只做 AST 上的纯计算：
 *
 *   - `collectWorkers`：找出表达式里产生节点/外部 IO 的调用
 *   - `LLM_SLOT_ARGS`：`llm.*` 里不走节点输入的槽位参数名
 *   - `describeExpr`：给报错用的表达式简述
 *
 * 抽成独立模块是为了让 `checker.ts` 只保留「检查器类本身」，可读性更好。
 */

import { helperTypeOf, helperTypesAll } from "@silvermelon233/cflows-helpers";
import { getBuiltinFn } from "@silvermelon233/cflows-schema";
import { getFunction } from "@silvermelon233/cflows-engine";
import type { Expr, Pos } from "./ast.js";

/** 一个会产生节点 / 做外部 IO 的调用。 */
export interface WorkerCall {
  readonly name: string;
  readonly pos: Pos;
}

/**
 * 收集表达式里所有「外部操作」（见 `verifyOneWorker`）。
 *
 * 判定：
 *
 *   llm.*                    外部（模型调用）
 *   prompt 模板               外部（一个 prompt 节点）
 *   注册函数                  外部（一次外部 IO）
 *   内建函数 / helper          不是 —— 继续递归进它的实参即可
 *
 * 模板内部的 `${...}` **不展开**：prompt 是另一门语言，里面的表达式由
 * 模板检查器单独负责，flow 的「一条语句一个外部操作」不适用于模板正文
 * （模板里也不可能出现 llm 调用 —— 那没有执行语义）。
 */
export function collectWorkers(e: Expr, out: WorkerCall[] = []): WorkerCall[] {
  if (!e || typeof e !== "object") return out;

  switch (e.kind) {
    case "template":
      out.push({ name: "prompt", pos: e.pos });
      return out;

    case "call": {
      /* 内建函数与 helper 是纯值变换，递归实参即可 */
      const isBuiltin = getBuiltinFn(e.fn) !== undefined;
      const isHelper = helperTypeOf(e.fn) !== undefined || helperTypesAll().has(e.fn);
      const isRegistered = getFunction(e.fn) !== undefined;

      if (!isBuiltin && !isHelper && (isRegistered || e.fn.startsWith("llm."))) {
        out.push({ name: e.fn, pos: e.pos });
      }
      for (const a of e.args) {
        /* `returns=` 是**类型表达式**，不是值 —— 别递归进去 */
        if (a.name === "returns") continue;
        collectWorkers(a.value, out);
      }
      return out;
    }

    case "arith":
    case "concat":
      collectWorkers(e.left, out);
      collectWorkers(e.right, out);
      return out;

    case "index":
      collectWorkers(e.target, out);
      collectWorkers(e.index, out);
      return out;

    case "slice":
      collectWorkers(e.target, out);
      if (e.start) collectWorkers(e.start, out);
      if (e.end) collectWorkers(e.end, out);
      return out;

    case "attr":
      collectWorkers(e.target, out);
      return out;

    case "not":
      collectWorkers(e.inner, out);
      return out;

    case "and":
    case "or":
      for (const it of e.items) collectWorkers(it, out);
      return out;

    case "array":
      for (const it of e.items) collectWorkers(it, out);
      return out;

    case "object":
      /* 注意：`llm.object` 的 `returns=` 是**类型表达式**，不是值 —— 由
       * verifyCall 跳过，不会走到这里。这里只处理真正的对象字面量。 */
      for (const f of (e as { fields?: readonly { value: Expr }[] }).fields ?? []) {
        collectWorkers(f.value, out);
      }
      return out;

    default:
      return out;
  }
}

/**
 * `llm.*` 里**不走节点输入**的参数（值是字面量/表达式，不是字段源）。
 *
 * 这些由 lower 的 `llmSlots()` 直接读取，不需要「从哪个字段读」。
 */
export const LLM_SLOT_ARGS = new Set([
  "profile",
  "model",
  "fallbackModel",
  "temperature",
  "maxRetries",
  "timeoutMs",
]);

/** 给报错用的表达式简述。 */
export function describeExpr(e: Expr): string {
  switch (e.kind) {
    case "string":
      return "字符串字面量";
    case "number":
      return "数字字面量";
    case "bool":
      return "布尔字面量";
    case "null":
      return "null";
    case "call":
      return `函数调用 ${e.fn}(...)`;
    case "template":
      return "prompt 模板";
    case "arith":
      return "算术表达式";
    case "concat":
      return "拼接表达式";
    case "array":
      return "数组";
    case "object":
      return "对象字面量";
    default:
      return "表达式";
  }
}
