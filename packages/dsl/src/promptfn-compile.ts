/**
 * **promptfn 检查的唯一实现**（签名解析 / 环检测 / 函数体检查 / 失败隔离）。
 *
 * ## 为什么要独立编译 + 失败隔离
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
 * ## 分成三段导出（供 flow 内联检查复用）
 *
 * `checkFlow` 里 promptfn 的函数体**能引用 flow 的中间变量**，而签名解析
 * （绑定到 `input.*`/`output.*`）发生在 field 类型表还没推导完成的阶段。
 * 所以分成三段，checker 可以按自己的时机分别调用：
 *
 *   ① `collectPromptFnSigs`   仅签名（不改符号、不检查体）
 *   ② `checkPromptFnProblems` 依赖 / 环 / 函数体（给定签名 + 字段查表）
 *   ③ `compilePromptFns`      ①+②+失败隔离组装（独立校验用，一步到位）
 *
 * 这样「flow 内联」与「独立校验」走的是**同一套规则**，不会再出现两处
 * 实现慢慢飘移的问题。
 */

import type { FieldType } from "@silvermelon233/cflows-schema";
import {
  resolveInTable,
  sameShape,
  ignoreNullishField,
  fieldKindName,
  ownerOf,
  typeAtPath,
} from "@silvermelon233/cflows-schema";
import { helperTypeOf } from "@silvermelon233/cflows-helpers";
import { checkTemplateBody } from "./template-check.js";
import { typeOfAst } from "./expr-type.js";
import { templateHelperCalls } from "./template-refs.js";
import { narrowDerived, zodToFieldType } from "@silvermelon233/cflows-schema";
import type { CheckError } from "./checker.js";
import type { CondExpr, Expr, Pos, PromptFnStmt } from "./ast.js";
import type { FlowContract } from "@silvermelon233/cflows-schema";
import type { MacroDef } from "./template-render.js";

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
  /** 编译成功的 fn 签名（名字 → 参数/返回类型），供调用方校验调用点。 */
  readonly sigs: ReadonlyMap<
    string,
    { readonly params: readonly { readonly name: string; readonly type: FieldType }[]; readonly ret: FieldType }
  >;
}

/** 编译 promptfn 时可注入的环境（flow 内联检查用；独立校验可不传）。 */
export interface PromptFnCompileEnv {
  /** 字段路径 → 类型（契约之外，例如 flow 已推导的中间变量）。 */
  readonly fieldType?: (path: string) => FieldType | null;
  /** 旧宏表（兼容期）。 */
  readonly macros?: ReadonlyMap<string, MacroDef>;
}

/** 一个 promptfn 的签名（参数/返回类型已解析）。 */
export interface PromptFnSig {
  readonly name: string;
  readonly params: readonly { readonly name: string; readonly type: FieldType }[];
  readonly ret: FieldType;
  readonly stmt: PromptFnStmt;
}

function errAt(
  at: Pos,
  message: string,
  hint?: string,
  code?: CheckError["code"],
  params?: Readonly<Record<string, string | number>>,
): CheckError {
  return {
    line: at.line,
    column: at.column,
    message,
    ...(hint ? { hint } : {}),
    ...(code ? { code } : {}),
    ...(params ? { params } : {}),
  };
}

/* ══════════════ ① 签名解析 ══════════════ */

/**
 * 解析一组 promptfn 的签名（参数绑定 / 返回绑定 → 类型）。
 *
 * 只做签名：重名、名字被占用、绑定指向未知字段都在这里报。
 * 返回成功的签名表 + 全部签名错误（按 fn 名分组）。
 */
export function collectPromptFnSigs(
  defs: readonly PromptFnStmt[],
  fieldTypeAt: (path: string) => FieldType | null,
): {
  readonly sigs: Map<string, PromptFnSig>;
  readonly errorsByName: Map<string, CheckError[]>;
} {
  const sigs = new Map<string, PromptFnSig>();
  const errorsByName = new Map<string, CheckError[]>();
  const pushErr = (name: string, e: CheckError) => {
    const list = errorsByName.get(name) ?? [];
    list.push(e);
    errorsByName.set(name, list);
  };

  const resolveBind = (bind: string, at: Pos, owner: string): FieldType | null => {
    const wantElem = bind.endsWith("[]");
    const path = wantElem ? bind.slice(0, -2) : bind;
    const base = fieldTypeAt(path);
    if (!base) {
      pushErr(
        owner,
        errAt(
          at,
          `promptfn 的类型绑定指向未知字段：${bind}`,
          "类型只能绑定已有字段（如 input.facts / input.facts[0]）。",
          "promptfn-bind-unknown",
          { bind },
        ),
      );
      return null;
    }
    if (!wantElem) return base;
    if (base.kind !== "array") {
      pushErr(owner, errAt(at, `promptfn 的 [0] 只能用于数组字段：${bind}`, "该字段不是数组。", "promptfn-bind-not-array", { bind }));
      return null;
    }
    return base.items;
  };

  const seen = new Set<string>();
  for (const def of defs) {
    if (seen.has(def.name)) {
      pushErr(def.name, errAt(def.pos, `promptfn ${def.name} 重复定义`, undefined, "promptfn-dup", { name: def.name }));
      continue;
    }
    seen.add(def.name);
    const owner = ownerOf(def.name);
    if (owner !== undefined && owner !== "variable") {
      pushErr(def.name, errAt(def.pos, `名字 "${def.name}" 已被占用，不能用作 promptfn 名`, undefined, "name-taken", { name: def.name }));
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
  return { sigs, errorsByName };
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

/* ══════════════ ② 依赖 / 环 / 函数体 ══════════════ */

/**
 * 检查 promptfn 的问题（依赖 / 环 / 函数体），失败隔离。
 *
 * @param defs        全部定义
 * @param sigs        已成功解析的签名（缺失 = 签名阶段已失败）
 * @param fieldTypeAt 字段类型查表（flow 内联检查时可看到 flow 中间变量）
 * @param macros      旧宏表（兼容期）
 * @returns okFns（编译成功的 fn 名集合）+ 每个 fn 的错误（不含签名错误）
 */
export function checkPromptFnProblems(
  defs: readonly PromptFnStmt[],
  sigs: ReadonlyMap<string, PromptFnSig>,
  fieldTypeAt: (path: string) => FieldType | null,
  macros?: ReadonlyMap<string, MacroDef>,
): {
  readonly okFns: Set<string>;
  readonly errorsByName: Map<string, CheckError[]>;
} {
  const errorsByName = new Map<string, CheckError[]>();
  const pushErr = (name: string, e: CheckError) => {
    const list = errorsByName.get(name) ?? [];
    list.push(e);
    errorsByName.set(name, list);
  };

  /* ---------- 依赖图（fn 体引用了哪些 fn） ---------- */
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

  /* ---------- 环检测（环上的 fn 视为失败） ---------- */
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

  /* ---------- 逐个检查 fn 体（只对「签名成功且不在环上」的 fn） ---------- */
  const okFns = new Set<string>();
  const order = topoOrder(allNames, deps, cycleNames);

  for (const name of order) {
    const sig = sigs.get(name);
    if (!sig) continue; // 签名失败
    if (cycleNames.has(name)) continue; // 环上

    // 依赖检查：引用了「不存在 / 签名失败 / 环上 / 编译失败」的 fn → 报不存在
    let depBroken = false;
    for (const d of deps.get(name) ?? []) {
      if (!okFns.has(d)) {
        pushErr(
          name,
          errAt(sig.stmt.pos, `promptfn ${name} 引用了不可用的函数：${d}（该函数编译失败或不存在）`, undefined, "promptfn-ref-unavailable", { name, dep: d }),
        );
        depBroken = true;
      }
    }
    if (depBroken) continue;

    // 检查函数体
    const before = (errorsByName.get(name) ?? []).length;
    checkBody(sig, fieldTypeAt, sigs, okFns, errorsByName, name, macros);
    const after = (errorsByName.get(name) ?? []).length;
    if (after === before) okFns.add(name);
  }

  /* ---------- 环上的 fn 补上「循环依赖」错误 ---------- */
  for (const name of cycleNames) {
    if ((errorsByName.get(name) ?? []).length > 0) continue;
    pushErr(name, cycleErrorMessage(name, errAt));
  }

  return { okFns, errorsByName };
}

function cycleErrorMessage(name: string, err: typeof errAt): CheckError {
  return err({ line: 1, column: 1 }, `promptfn ${name} 处于循环依赖中（禁止递归）`, "prompt 函数必须无环。", "promptfn-cycle", { name });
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
  sig: PromptFnSig,
  fieldTypeAt: (path: string) => FieldType | null,
  sigs: ReadonlyMap<string, PromptFnSig>,
  okFns: ReadonlySet<string>,
  errorsByName: Map<string, CheckError[]>,
  selfName: string,
  macros?: ReadonlyMap<string, MacroDef>,
): void {
  const push = (e: CheckError): void => {
    const list = errorsByName.get(selfName) ?? [];
    list.push(e);
    errorsByName.set(selfName, list);
  };
  const { stmt, ret } = sig;
  const paramEnv = new Map<string, FieldType>(sig.params.map((p) => [p.name, p.type]));

  /* 模板体固定 str；表达式体推类型 */
  if (stmt.body.kind === "template") {
    if (stmt.returnBind && ret.kind !== "str") {
      push(
        errAt(
          stmt.returnPos ?? stmt.pos,
          `promptfn ${stmt.name} 的模板体返回 str，但声明了 ${fieldKindName(ret)} 的返回绑定`,
          "模板体只能返回 str；要返回别的类型请用表达式体。",
          "promptfn-template-str",
          { name: stmt.name, want: fieldKindName(ret) },
        ),
      );
    }
    const issues = checkTemplateBody(
      stmt.body.body,
      {
        fieldType: (path) => {
          const root = path.split(".")[0]!;
          const pt = paramEnv.get(root);
          if (pt) return typeAtPath(pt, path.split(".").slice(1).join("."));
          return fieldTypeAt(path);
        },
        ...(macros ? { macros } : {}),
        promptFns: promptFnsView(sigs, okFns),
      },
      stmt.body.pos,
    );
    for (const i of issues) push(errAt({ line: i.line, column: i.column }, i.message, i.hint, i.code, i.params));
    return;
  }

  /* 表达式体：类型必须与返回类型一致 */
  const t = exprTypeInEnv(stmt.body.value, fieldTypeAt, paramEnv, sigs, okFns);
  if (t && !sameShape(ignoreNullishField(t), ignoreNullishField(ret))) {
    push(
      errAt(
        stmt.body.pos,
        `promptfn ${stmt.name} 的表达式体类型 ${fieldKindName(t)} 与返回类型 ${fieldKindName(ret)} 不符`,
        undefined,
        "promptfn-return-mismatch",
        { name: stmt.name, got: fieldKindName(t), want: fieldKindName(ret) },
      ),
    );
  }
}

/** 给模板检查用的 promptfn 视图（只含编译成功的，保证「引用失败 fn」被当成未知）。 */
function promptFnsView(
  sigs: ReadonlyMap<string, PromptFnSig>,
  okFns: ReadonlySet<string>,
): ReadonlyMap<string, { readonly params: readonly FieldType[]; readonly ret: FieldType }> {
  const m = new Map<string, { readonly params: readonly FieldType[]; readonly ret: FieldType }>();
  for (const [name, sig] of sigs) {
    if (!okFns.has(name)) continue; // 失败的 fn 不给模板看到 → 引用它会报「未知」
    m.set(name, { params: sig.params.map((p) => p.type), ret: sig.ret });
  }
  return m;
}

/** 在形参作用域里推表达式类型；promptfn 调用只认编译成功的。 */
function exprTypeInEnv(
  e: Expr | CondExpr,
  fieldTypeAt: (path: string) => FieldType | null,
  locals: ReadonlyMap<string, FieldType>,
  sigs: ReadonlyMap<string, PromptFnSig>,
  okFns: ReadonlySet<string>,
): FieldType | null {
  const typeOfField = (path: string): FieldType | null => {
    const root = path.split(".")[0]!;
    const lt = locals.get(root);
    if (lt) return typeAtPath(lt, path.split(".").slice(1).join("."));
    return fieldTypeAt(path);
  };
  const helperRet = (name: string): FieldType | null => {
    const sig = sigs.get(name);
    if (sig) return okFns.has(name) ? sig.ret : null; // 失败 fn 不可用
    return helperTypeOf(name)
      .map((ht) => zodToFieldType(ht.returns, "output"))
      .unwrapOr(null);
  };
  const t = typeOfAst(e, typeOfField, helperRet, {}, new Map());
  return t ? narrowDerived(t) : null;
}

/* ══════════════ ③ 完整编译（独立校验用） ══════════════ */

/**
 * 编译一组 promptfn（顺序无关 + 失败隔离）。
 *
 * 这是 promptfn 检查的**唯一入口**：内部依次做签名解析、依赖/环/函数体
 * 检查、按失败隔离组装结果。
 *
 * @param defs     `.promptfn` 里的全部定义
 * @param contract 所属 flow 的场景契约（input/output 字段类型）
 * @param env      可选注入（flow 内联检查时提供 flow 字段类型 / 宏）
 */
export function compilePromptFns(
  defs: readonly PromptFnStmt[],
  contract?: FlowContract,
  env?: PromptFnCompileEnv,
): PromptFnsCompileResult {
  /* 契约类型表 */
  const types = new Map<string, FieldType>();
  if (contract) {
    types.set("input", contract.input);
    types.set("output", { kind: "object", fields: { ...contract.output } });
  }
  const fieldTypeAt = (path: string): FieldType | null => {
    if (env?.fieldType) {
      const t = env.fieldType(path);
      if (t) return t;
    }
    const raw = resolveInTable(types, path);
    return raw ? narrowDerived(raw) : null;
  };

  /* ① 签名 */
  const { sigs, errorsByName: sigErrors } = collectPromptFnSigs(defs, fieldTypeAt);
  /* ② 依赖 / 环 / 函数体 */
  const { okFns, errorsByName: bodyErrors } = checkPromptFnProblems(
    defs,
    sigs,
    fieldTypeAt,
    env?.macros,
  );

  /* ③ 合并错误（签名错误 + 体错误） */
  const merged = new Map<string, CheckError[]>();
  for (const [n, es] of sigErrors) merged.set(n, [...es]);
  for (const [n, es] of bodyErrors) merged.set(n, [...(merged.get(n) ?? []), ...es]);

  /* ④ 组装 */
  const byName = new Map<string, PromptFnCompileResult>();
  for (const def of defs) {
    byName.set(def.name, {
      name: def.name,
      ok: okFns.has(def.name),
      errors: merged.get(def.name) ?? [],
    });
  }
  const sigsOut = new Map<
    string,
    { readonly params: readonly { readonly name: string; readonly type: FieldType }[]; readonly ret: FieldType }
  >();
  for (const [n, s] of sigs) {
    if (okFns.has(n)) sigsOut.set(n, { params: s.params, ret: s.ret });
  }
  return { byName, include: [...okFns], sigs: sigsOut };
}

/* 保留旧导出类型，便于外部引用 */
export type { FlowContract };
