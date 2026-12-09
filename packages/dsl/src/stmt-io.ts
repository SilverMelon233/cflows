/**
 * **语句 ↔ 字段**：算出每条语句读哪些字段、写哪些字段。
 *
 * ## 为什么要单独一层
 *
 * 图要画**数据依赖**（`planning → reply`），而不只是语句顺序。依赖来自
 * 字段读写：
 *
 *   `prompt.feedback = prompt '''...${planning.branch}...'''`   读 planning.branch
 *   `planning = llm.object(...)`                                写 planning.*
 *
 * 于是「planning 的产出 → prompt.feedback 的输入」是一条边。
 *
 * ## 与引擎 DAG 的关系
 *
 * 引擎里（`lower` 之后的 StoredFlow）已经有完整的 `from`/`to`，但那是
 * **lower 之后的节点**（`llmPlanning` / `setOutputText`），id 与 AST 语句
 * 路径（`"3"` / `"6"`）是两套编号 —— 编辑器要的是后者的 id，否则没法
 * 用 id 调 `/patch`。
 *
 * 所以这里在 **AST 层**重算一遍读写关系，与引擎的 DAG 同构但不依赖它。
 *
 * ## 错误一律走 Result
 *
 * 这里会碰到「AST 里出现没处理过的节点类型」—— 那不是运行时故障，
 * 而是**这一层的不变量被打破**。用 `Result` 表达，由调用方决定怎么呈现：
 *
 *   · 编辑器画图时 → 显示「这份 flow 无法画图：…」
 *   · 脚本校验时   → 直接失败退出
 *
 * **不抛异常**：抛出来会把这两种场景压成一种（进程崩），而且中间层
 * 无法附加信息。
 */

import { err, ok, type Result } from "neverthrow";
import type { InvariantError } from "@silvermelon233/cflows-schema";
import type { Expr, Stmt } from "./ast.js";
import { templateFieldRefs } from "./template-refs.js";

/** 一条语句的读写集合。 */
export interface StmtIO {
  readonly reads: readonly string[];
  readonly writes: readonly string[];
}

/** 模板里的局部变量（`for` 变量），不是 world 字段。 */
function isLocal(name: string): boolean {
  /* 全下划线开头的都是模板局部（`__f` / `__x`），约定见 flows 里的写法 */
  return name.startsWith("__");
}

/** 从一个表达式里收集字段引用。 */
function collectFields(
  e: Expr | { kind: string },
  out: Set<string>,
): Result<void, InvariantError> {
  const anyE = e as unknown as Record<string, unknown>;

  /**
   * 批量收集子表达式 —— 任一个失败就把错误往上抛。
   *
   * 写成局部函数是因为下面十几种节点都是「遍历几个子节点」的同一形状，
   * 逐个写 `if (r.isErr()) return r` 会让分支淹没在样板里。
   */
  const each = (children: readonly unknown[]): Result<void, InvariantError> => {
    for (const c of children) {
      const r = collectFields(c as Expr, out);
      if (r.isErr()) return err(r.error);
    }
    return ok(undefined);
  };

  switch (e.kind) {
    /*
     * 字面量：没有字段依赖。
     *
     * 显式列出来（而不是靠 default 兜）—— 这样 AST 新增一个字面量类型时
     * 会落进 default 的报错，逼人来确认「它真的没有依赖」。
     */
    case "string":
    case "number":
    case "bool":
    case "null":
      return ok(undefined);

    case "slice":
      return collectFields(anyE["target"] as Expr, out);

    case "field": {
      const p = anyE["path"];
      if (typeof p !== "string") {
        return err(`field 节点没有 path（kind=field）`);
      }
      if (!isLocal(p)) out.add(p);
      return ok(undefined);
    }

    case "template": {
      /*
       * prompt 正文：用 `templateFieldRefs` 解析 `${...}` 里的字段。
       *
       * 它返回的是**模板里出现过的路径**，可能带局部变量（`__f.title`），
       * 这里按前缀过滤掉。
       */
      const body = anyE["body"];
      if (typeof body !== "string") {
        return err(`template 节点没有 body（kind=template）`);
      }
      for (const f of templateFieldRefs(body)) {
        if (!isLocal(f)) out.add(f);
      }
      return ok(undefined);
    }

    case "call": {
      /*
       * `llm.object(returns={...})` 的 `returns` 是**类型语法**，不是值表达式 ——
       * 它在 AST 里长得像 object，但 `fields` 的结构不同，当值遍历会报
       * 「fields is not iterable」。
       *
       * 类型声明里没有字段依赖，直接跳过。
       */
      const args = anyE["args"] as readonly { name: string; value: Expr }[] | undefined;
      if (!args) {
        return err(`call 节点没有 args（fn=${String(anyE["fn"])}）`);
      }
      return each(args.filter((a) => a.name !== "returns").map((a) => a.value));
    }

    case "arith":
    case "compare":
    case "concat":
      return each([anyE["left"], anyE["right"]]);

    case "and":
    case "or":
      return each((anyE["items"] as readonly Expr[] | undefined) ?? []);

    case "not":
      return collectFields(anyE["expr"] as Expr, out);

    case "array":
      return each((anyE["items"] as readonly Expr[] | undefined) ?? []);

    case "object": {
      const fields = anyE["fields"] as readonly { value: Expr }[] | undefined;
      if (!fields) return err(`object 节点没有 fields（kind=object）`);
      return each(fields.map((f) => f.value));
    }

    case "index":
      return each([anyE["target"], anyE["index"]]);

    case "attr":
      /* `a.b` 若整体是字段会走 field 分支；这里处理「在表达式结果上取字段」 */
      return collectFields(anyE["target"] as Expr, out);

    case "elementOf": {
      const left = collectFields(anyE["left"] as Expr, out);
      if (left.isErr()) return err(left.error);
      const right = anyE["right"];
      /* `right` 可能是字面量元组（数组）或容器字段（FieldRef） */
      return Array.isArray(right) ? each(right) : collectFields(right as Expr, out);
    }

    case "isEmpty":
      /* 一元算子：只有 left */
      return collectFields(anyE["left"] as Expr, out);

    default:
      /*
       * **不兜底。**
       *
       * 这里漏掉一种表达式，后果是「依赖边静默缺失」：图看起来没问题，
       * 实际少了 `planning → reply` 那条线，用户以为两段无关。
       *
       * 所以返回错误，让调用方把「画不出图」的原因显示出来。
       */
      return err(
        `未处理的表达式 kind "${e.kind}" —— ` +
          `字段依赖会因此缺失。请在 stmt-io.ts 的 collectFields 里补上它的分支。`,
      );
  }
}

/** 一条语句读了什么、写了什么。 */
export function stmtIO(s: Stmt): Result<StmtIO, InvariantError> {
  if (s.kind !== "assign") return ok({ reads: [], writes: [] });

  const reads = new Set<string>();
  const r = collectFields(s.value, reads);
  if (r.isErr()) return err(r.error);

  /*
   * 写：`output.x` 与普通字段一视同仁 —— 依赖边靠「谁写了谁读的字段」
   * 连起来，output 也是被读的对象（`fnoutText` 读 `reply`）。
   */
  const writes = s.targets.map((t) => t.path);

  /* 自己写自己读不算依赖（`x = x + 1` 是自环，另由 compileFlow 检查） */
  for (const w of writes) reads.delete(w);

  return ok({ reads: [...reads], writes });
}

/**
 * **字段归属**：某个字段的「生产者语句」。
 *
 * `.flow` 里字段是扁平的：写了 `planning`（对象）就有 `planning.branch`。
 * 所以判断「谁产出 `planning.branch`」要按**前缀**匹配：写了 `planning`
 * 的语句就是 `planning.branch` 的生产者。
 *
 * 返回 `string | null` 而不是 `Result` —— 「没人产出它」是**正常情况**
 * （比如它来自 `input.*` 或外部 seed），不是错误。
 */
export function producerOf(
  field: string,
  writers: ReadonlyMap<string, readonly string[]>,
): string | null {
  /* 精确匹配优先 */
  const exact = writers.get(field);
  if (exact && exact.length > 0) return exact[0]!;

  /* 逐级向上找：`planning.branch.x` → `planning.branch` → `planning` */
  const segs = field.split(".");
  for (let i = segs.length - 1; i > 0; i--) {
    const prefix = segs.slice(0, i).join(".");
    const hit = writers.get(prefix);
    if (hit && hit.length > 0) return hit[0]!;
  }
  return null;
}