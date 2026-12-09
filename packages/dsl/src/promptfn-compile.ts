/**
 * **逐个 promptfn 独立编译 + 失败隔离**。
 *
 * ## 为什么单独一个模块
 *
 * 前端编辑一个 promptfn 时，要**只看到这个 fn 自己的报错**，而不是整份 flow
 * 或整份 `.promptfn` 的错误。同时——**编译失败的 fn 不进入编译结果**（状态
 * = 编译失败），引用它的 fn 只会报「fn 不存在」，不会连锁报一堆无关错误。
 *
 * ## 语义
 *
 * 1. 契约来自**所属 flow 的场景**（input/output 字段类型）。
 * 2. 先解析每个 fn 的**签名**（参数/返回绑定类型）。签名错 → 该 fn 失败。
 * 3. 依赖关系：fn 体里调用了哪些 fn。
 *    - 引用了**不存在的 fn** → 当前 fn 报「fn 不存在」，失败。
 *    - 引用了**编译失败的 fn** → 当前 fn 报「fn 不存在」（因为它不进结果集），失败。
 *    - 存在环 → 环上 fn 全部失败。
 * 4. 只有依赖都成功的 fn，才检查函数体；体错 → 该 fn 失败。
 *
 * ## 输出
 *
 * `Map<name, PromptFnCompileResult>`，每个 fn 独立的结果。
 * 编排器要「只报当前 fn」就取那一个；要全量就遍历。
 */

import type { FieldType } from "@silvermelon233/cflows-schema";
import {
  TypeEnv,
  resolveInTable,
  sameShape,
  ignoreNullishField,
  fieldKindName,
  ownerOf,
} from "@silvermelon233/cflows-schema";
import { helperTypeOf, helperTypesAll } from "@silvermelon233/cflows-helpers";
import { checkTemplateBody } from "./template-check.js";
import { typeOfAst } from "./expr-type.js";
import { parseExprCode } from "./parser.js";
import { templateHelperCalls } from "./template-refs.js";
import { fromJsonSchema } from "@silvermelon233/cflows-schema";
import { z as zod } from "zod";
import type { CheckError } from "./checker.js";
import type { CondExpr, Expr, Pos, PromptFnStmt } from "./ast.js";
import type { FlowContract } from "@silvermelon233/cflows-schema";

/** 一个 fn 的编译结果。 */
export interface PromptFnCompileResult {
  readonly name: string;
  /** 编译是否成功。失败 = 不进入可用结果集。 */
  readonly ok: boolean;
  readonly errors: readonly CheckError[];
}

export interface PromptFnsCompileResult {
  /** 每个 fn 名 → 结果（含失败的）。 */
  readonly byName: ReadonlyMap<string, PromptFnCompileResult>;
  /** 只含编译成功的 fn（可用结果集）。 */
  readonly include: readonly string[];
}

interface FnSig {
  readonly name: string;
  readonly params: { readonly name: string; readonly type: FieldType }[];
  readonly ret: FieldType;
  readonly stmt: PromptFnStmt;
}

/**
 * 编译一组 promptfn（顺序无关 + 失败隔离）。
 *
 * @param defs     `.promptfn` 里的全部定义
 * @param contract 所属 flow 的场景契约（input/output 字段类型）
 */
export function compilePromptFns(
  defs: readonly PromptFnStmt[],
  contract?: FlowContract,
): PromptFnsCompileResult {
  /* ---------- 契约类型表 ---------- */
  const types = new Map<string, FieldType>();
  if (contract) {
    types.set("input", contract.input);
    types.set("output", { kind: "object", fields: { ...contract.output } });
  }
  const errAt = (at: Pos, message: string, hint?: string): CheckError => ({
    line: at.line,
    column: at.column,
    message,
    ...(hint ? { hint } : {}),
  });

  /* ---------- ① 解析签名（每个 fn 独立） ---------- */
  const errorsByName = new Map<string, CheckError[]>();
  const sigs = new Map<string, FnSig>();
  const pushErr = (name: string, e: CheckError) => {
    const list = errorsByName.get(name) ?? [];
    list.push(e);
    errorsByName.set(name, list);
  };

  const resolveBind = (bind: string, at: Pos, owner: string): FieldType | null => {
    const wantElem = bind.endsWith("[]");
    const path = wantElem ? bind.slice(0, -2) : bind;
    const base = resolveInTable(types, path);
    if (!base) {
      pushErr(owner, errAt(at, `类型绑定指向未知字段：${bind}`, "只能绑定 input/output 里已有的字段（如 input.facts、input.facts[0]）。"));
      return null;
    }
    if (!wantElem) return base;
    if (base.kind !== "array") {
      pushErr(owner, errAt(at, `[0] 只能用于数组字段：${bind}`));
      return null;
    }
    return base.items;
  };

  const seen = new Set<string>();
  for (const def of defs) {
    if (seen.has(def.name)) {
      pushErr(def.name, errAt(def.pos, `promptfn ${def.name} 重复定义`));
      continue;
    }
    seen.add(def.name);
    const owner = ownerOf(def.name);
    if (owner !== undefined && owner !== "variable") {
      pushErr(def.name, errAt(def.pos, `名字 "${def.name}" 已被占用，不能用作 promptfn 名`));
      continue;
    }
    const params: { name: string; type: FieldType }[] = [];
    let sigOk = true;
    for (const p of def.params) {
      const t = resolveBind(p.bind, p.pos, def.name);
      if (!t) {
        sigOk = false;
        break;
      }
      params.push({ name: p.name, type: t });
    }
    if (!sigOk) continue;
    let ret: FieldType;
    if (def.returnBind) {
      const t = resolveBind(def.returnBind, def.returnPos ?? def.pos, def.name);
      if (!t) continue;
      ret = t;
    } else {
      ret = { kind: "str" };
    }
    sigs.set(def.name, { name: def.name, params, ret, stmt: def });
  }

  /* ---------- ② 依赖图（fn 体引用了哪些 fn） ---------- */
  const allNames = new Set(defs.map((d) => d.name));
  const deps = new Map<string, Set<string>>();
  for (const def of defs) {
    const calls = new Set<string>();
    if (def.body.kind === "template") {
      for (const c of templateHelperCalls(def.body.body)) {
        if (allNames.has(c.helper)) calls.add(c.helper);
      }
    } else {
      collectCallNames(def.body.value, calls, allNames);
    }
    deps.set(def.name, calls);
  }

  /* ---------- ③ 拓扑：某 fn 依赖「签名失败/不存在/处于环上」→ 它报 fn 不存在 ---------- */
  const sigFailed = new Set<string>(); // 签名就失败的 fn
  for (const def of defs) {
    if (!sigs.has(def.name)) sigFailed.add(def.name);
  }

  // 环检测：处于环上的 fn 视为失败
  const cycleNames = new Set<string>();
  {
    const WHITE = 0, GRAY = 1, BLACK = 2;
    const color = new Map<string, number>();
    for (const n of allNames) color.set(n, WHITE);
    const stack: string[] = [];
    const dfs = (n: string): void => {
      color.set(n, GRAY);
      stack.push(n);
      for (const m of deps.get(n) ?? []) {
        if (!allNames.has(m)) continue;
        const c = color.get(m) ?? WHITE;
        if (c === GRAY) {
          const idx = stack.indexOf(m);
          for (const x of stack.slice(idx)) cycleNames.add(x);
          cycleNames.add(m);
        } else if (c === WHITE) dfs(m);
      }
      stack.pop();
      color.set(n, BLACK);
    };
    for (const n of allNames) if ((color.get(n) ?? WHITE) === WHITE) dfs(n);
  }

  /* ---------- ④ 逐个检查 fn 体（只对「签名成功且不在环上」的 fn） ---------- */
  const okFns = new Set<string>(); // 编译成功
  // 先处理非环、签名成功的 fn；它们若依赖了失败的 fn，则自身失败
  // 用迭代到不动点（依赖链传导）
  const order = topoOrder(allNames, deps, cycleNames);

  for (const name of order) {
    const sig = sigs.get(name);
    if (!sig) continue; // 签名失败，已在 sigFailed
    if (cycleNames.has(name)) continue; // 环上

    // 依赖检查：引用了「不存在 / 签名失败 / 环上 / 编译失败」的 fn → 报不存在
    let depBroken = false;
    for (const d of deps.get(name) ?? []) {
      if (!okFns.has(d)) {
        const def = sig.stmt;
        pushErr(name, errAt(def.pos, `promptfn ${name} 引用了不可用的函数：${d}（该函数编译失败或不存在）`));
        depBroken = true;
      }
    }
    if (depBroken) continue;

    // 检查函数体
    const before = (errorsByName.get(name) ?? []).length;
    checkBody(sig, types, sigs, okFns, errAt, pushErr, name);
    const after = (errorsByName.get(name) ?? []).length;
    if (after === before) okFns.add(name);
  }

  /* ---------- ⑤ 组装结果 ---------- */
  const byName = new Map<string, PromptFnCompileResult>();
  for (const def of defs) {
    const errs = errorsByName.get(def.name) ?? [];
    byName.set(def.name, {
      name: def.name,
      ok: okFns.has(def.name),
      errors: errs.length > 0 ? errs : cycleCycleErrors(def.name, cycleNames, deps, errAt),
    });
  }
  return { byName, include: [...okFns] };
}

/** 环上 fn 的报错（构造一条清晰的循环链）。 */
function cycleCycleErrors(
  name: string,
  cycleNames: Set<string>,
  deps: Map<string, Set<string>>,
  errAt: (at: Pos, m: string, h?: string) => CheckError,
): CheckError[] {
  if (!cycleNames.has(name)) return [];
  // 简单给出「存在循环依赖」——详细链由触发 DFS 时的集合 name 给
  return [errAt({ line: 1, column: 1 }, `promptfn ${name} 处于循环依赖中（禁止递归）`, "prompt 函数必须无环。")];
}

/** 拓扑序：被依赖的在前。环上的不进（单独处理）。 */
function topoOrder(
  names: Set<string>,
  deps: Map<string, Set<string>>,
  cycleNames: Set<string>,
): string[] {
  const out: string[] = [];
  const visited = new Set<string>();
  const visit = (n: string): void => {
    if (visited.has(n) || cycleNames.has(n)) return;
    visited.add(n);
    for (const d of deps.get(n) ?? []) if (names.has(d)) visit(d);
    out.push(n);
  };
  for (const n of names) visit(n);
  return out;
}

/** 检查一个 fn 的函数体（模板体 / 表达式体）。 */
function checkBody(
  sig: FnSig,
  types: ReadonlyMap<string, FieldType>,
  sigs: ReadonlyMap<string, FnSig>,
  okFns: ReadonlySet<string>,
  errAt: (at: Pos, m: string, h?: string) => CheckError,
  pushErr: (name: string, e: CheckError) => void,
  selfName: string,
): void {
  const { stmt, ret } = sig;
  const paramEnv = new Map<string, FieldType>(sig.params.map((p) => [p.name, p.type]));

  /* 返回类型 = str 的校验：模板体固定 str；表达式体推类型 */
  if (stmt.body.kind === "template") {
    if (stmt.returnBind && ret.kind !== "str") {
      pushErr(selfName, errAt(stmt.returnPos ?? stmt.pos,
        `promptfn ${stmt.name} 的模板体返回 str，但声明了 ${fieldKindName(ret)} 的返回绑定`,
        "模板体只能返回 str；要返回别的类型请用表达式体。"));
    }
    const issues = checkTemplateBody(
      stmt.body.body,
      {
        fieldType: (path) => {
          const root = path.split(".")[0]!;
          const pt = paramEnv.get(root);
          if (pt) return typeAtPathLocal(pt, path.split(".").slice(1).join("."));
          return resolveInTable(types, path);
        },
        promptFns: promptFnsViewForTemplate(sigs, okFns),
      },
      stmt.body.pos,
    );
    for (const i of issues) pushErr(selfName, errAt({ line: i.line, column: i.column }, i.message, i.hint));
    return;
  }

  /* 表达式体 */
  const t = exprTypeInLocals(stmt.body.value, types, paramEnv, sigs, okFns);
  if (t && !sameShape(ignoreNullishField(t), ignoreNullishField(ret))) {
    pushErr(selfName, errAt(stmt.body.pos,
      `promptfn ${stmt.name} 的表达式体类型 ${fieldKindName(t)} 与返回类型 ${fieldKindName(ret)} 不符`));
  }
}

/** `typeAtPath` 的本地版（对 object 下钻）。 */
function typeAtPathLocal(t: FieldType, path: string): FieldType | null {
  if (!path) return t;
  const segs = path.split(".");
  let cur: FieldType | undefined = t;
  for (const s of segs) {
    if (!cur || cur.kind !== "object") return null;
    cur = cur.fields[s];
  }
  return cur ?? null;
}

/** 给模板检查用的 promptfn 视图（只含编译成功的，保证「引用失败 fn」被当成未知）。 */
function promptFnsViewForTemplate(
  sigs: ReadonlyMap<string, FnSig>,
  okFns: ReadonlySet<string>,
): ReadonlyMap<string, { params: readonly FieldType[]; ret: FieldType }> {
  const m = new Map<string, { params: FieldType[]; ret: FieldType }>();
  for (const [name, sig] of sigs) {
    if (!okFns.has(name)) continue; // 失败的 fn 不给模板看到 → 引用它会报「未知」
    m.set(name, { params: sig.params.map((p) => p.type), ret: sig.ret });
  }
  return m;
}

/** 在形参作用域里推表达式类型；promptfn 只认编译成功的。 */
function exprTypeInLocals(
  e: Expr | CondExpr,
  types: ReadonlyMap<string, FieldType>,
  locals: ReadonlyMap<string, FieldType>,
  sigs: ReadonlyMap<string, FnSig>,
  okFns: ReadonlySet<string>,
): FieldType | null {
  const typeOfField = (path: string): FieldType | null => {
    const root = path.split(".")[0]!;
    const lt = locals.get(root);
    if (lt) return typeAtPathLocal(lt, path.split(".").slice(1).join("."));
    return resolveInTable(types, path);
  };
  const helperRet = (name: string): FieldType | null => {
    const sig = sigs.get(name);
    if (sig && okFns.has(name)) return sig.ret;
    if (sig && !okFns.has(name)) return null; // 失败 fn 不可用
    return helperTypeOf(name)
      .map((ht) => {
        try {
          return fromJsonSchema(zod.toJSONSchema(ht.returns as never, { io: "output" }) as unknown);
        } catch {
          return null;
        }
      })
      .unwrapOr(null);
  };
  return typeOfAst(e, typeOfField, helperRet, {}, new Map());
}

/** 从表达式 AST 收集被调用的 fn 名（递归所有子节点）。 */
function collectCallNames(e: unknown, out: Set<string>, nameSet: ReadonlySet<string>): void {
  const visit = (x: unknown): void => {
    if (!x || typeof x !== "object") return;
    const node = x as { kind?: string; fn?: string };
    if (node.kind === "call" && typeof node.fn === "string" && nameSet.has(node.fn)) out.add(node.fn);
    for (const key of Object.keys(node)) {
      const v = (node as Record<string, unknown>)[key];
      if (Array.isArray(v)) v.forEach(visit);
      else if (v && typeof v === "object") visit(v);
    }
  };
  visit(e);
}

/* parseExprCode 目前给未来扩展保留（模板体走 templateHelperCalls） */
export type { FlowContract };
