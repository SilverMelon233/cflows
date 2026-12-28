/**
 * **模板检查** —— 一个独立的检查单元。
 *
 * ## 为什么独立
 *
 * 模板和 flow 共用同一套**表达式语言**（同一个 `parseExprCode`、同一个
 * `evalValue`），但**块结构不同**（`${if}${endif}` vs `if {}`），**空白
 * 规则也不同**。所以它们是两个产品：
 *
 *   flow 编译      parse → check → lower → StoredFlow
 *   模板检查       解析模板块结构 → 检查每个插值/条件/迭代 → TemplateIssue[]
 *
 * 两者**互不影响**，各自可单独跑：
 *
 *   - 编辑器改一个 prompt 正文，只需要检查这一段模板（不需要重建整图）
 *   - CI 跑 flow 编译，可选地挂上模板检查
 *
 * 总检察 = flow 编译 + 模板检查，由调用方组合，而不是一方内嵌另一方
 * （也不是塞进 engine —— engine 是纯执行引擎，不该懂模板语法）。
 *
 * ## 它检查什么
 *
 *   ① 块结构配平（`${if}` / `${endif}`、`${for}` / `${endfor}`）
 *   ② 插值表达式：类型能否推出、是否是可渲染的标量
 *   ③ `${if}` 条件：必须是 bool，且语义规则与 flow 的 `if` 一致
 *   ④ `${for}` 容器：必须是数组
 *   ⑤ **helper 引用**：名字已注册、实参类型匹配、返回类型可推导
 *   ⑥ 宏（`.flow` 顶层 `helper`）展开后的内部检查
 *
 * ## 输入
 *
 * 只需要三样东西（都由调用方给，本模块不认识 flow 的 `TypeEnv`）：
 *
 *   types        字段路径 → 类型（含 `for` 引入的局部变量）
 *   aliases      `.format(name = expr)` 声明的别名
 *   macros       宏表
 */

import { z } from "zod";
import type { FieldType } from "@silvermelon233/cflows-schema";
import {
  zodToFieldType,
  fieldKindName,
  getBuiltinFn,
  ignoreNullishField,
  sameShape,
  typeAtPath,
  narrowDerived,
} from "@silvermelon233/cflows-schema";
import type { Pos } from "./ast.js";
import { parseTemplate } from "./template-ast.js";
import { checkTemplate, type MacroDef } from "./template-render.js";
import { getArrayFn } from "./array-fns.js";
import { parseExprCode } from "./parser.js";
import { checkCondExpr } from "./cond-semantics.js";
import { helperTypeOf, helperTypesAll } from "@silvermelon233/cflows-helpers";
import { templateHelperCalls } from "./template-refs.js";
import { typeOfAst, nameToFieldType } from "./expr-type.js";
import { type Expr } from "./ast.js";


/** 一条模板问题（带源码位置）。 */
export interface TemplateCheckIssue {
  readonly line: number;
  readonly column: number;
  /** 来自哪个文件（多文件包；单文件为 undefined）。 */
  readonly file?: string | null;
  readonly message: string;
  readonly hint?: string;
  readonly code?: import("./i18n.js").ErrorCode;
  readonly params?: Readonly<Record<string, string | number>>;
}

/** 检查模板所需的一切外部信息。 */
export interface TemplateCheckContext {
  /** 字段路径 → 类型。支持 `a.b` 下钻；查不到返回 null。 */
  readonly fieldType: (path: string) => FieldType | null;
  /** `.format(name = expr)` 声明的别名（名字 → 类型）。 */
  readonly aliases?: ReadonlyMap<string, FieldType>;
  /** 宏表（兼容期保留）。 */
  readonly macros?: ReadonlyMap<string, MacroDef>;
  /**
   * prompt 函数表（`.flow` 里的 `promptfn` 定义）。
   * 每个：参数类型（供校验实参）+ 返回类型（供推出调用类型）。
   */
  readonly promptFns?: ReadonlyMap<
    string,
    { readonly params: readonly FieldType[]; readonly ret: FieldType }
  >;
}

/**
 * 检查一段模板正文。
 *
 * 返回空数组 = 没问题。**不抛异常** —— 所有问题都在返回值里。
 *
 * 这是唯一入口：flow 编译会调它，编辑器也可以单独调它。
 */
export function checkTemplateBody(
  body: string,
  ctx: TemplateCheckContext,
  startPos: Pos = { line: 1, column: 1 },
): TemplateCheckIssue[] {
  const out: TemplateCheckIssue[] = [];

  /* ── ① 解析（块结构配平也在这里） ── */
  const tpl = parseTemplate(body, startPos);
  if (!tpl.ast) {
    /* 报第一个语法错误的行（相对于模板正文），并带上 startPos 的文件。 */
    const first = (tpl.errors ?? [])[0];
    return [
      {
        line: startPos.line + (first?.line ?? 1) - 1,
        column: first?.column ?? startPos.column,
        ...(startPos.file !== undefined ? { file: startPos.file } : {}),
        message: "模板解析失败",
        code: "template-parse-failed",
        hint:
          (tpl.errors ?? [])
            .slice(0, 3)
            .map((e) => `第 ${e.line} 行：${e.message}`)
            .join("\n") || undefined,
      },
    ];
  }

  const aliases = ctx.aliases ?? new Map();

  /* ── ② 结构 / 插值 / 条件 / 迭代 ── */
  /** 表达式类型诊断（`x + 1` 里 x 不是数值之类），带 Pos。 */
  const exprIssues: { pos: Pos; message: string; hint?: string; code?: import("./i18n.js").ErrorCode; params?: Readonly<Record<string, string | number>> }[] = [];

  const structural = checkTemplate(
    tpl.ast.nodes,
    {
      typeOf: (code, env) => {
        /*
         * 插值的类型诊断也要收集 —— `x + 1`（x 是 str）这类错误
         * 不能因为「checkTemplate 只关心能不能推出类型」就被丢掉。
         */
        const t = templateExprType(code, env, ctx, aliases, exprIssues);
        return t ? { name: fieldKindName(t), scalar: isScalarField(t), raw: t } : null;
      },
      evalExpr: () => undefined, /* 编译期不求值 */
      checkCond: (code, env) => templateCondIssues(code, env, ctx, aliases),
      ...(ctx.macros ? { macros: ctx.macros } : {}),
    },
    startPos,
  );
  /*
   * 类型诊断与结构诊断合并。
   *
   * 必须合并而不是二选一 —— 两类都是模板的问题，丢掉任何一类
   * 就等于「跳过语义检查」。
   */
  out.push(
    ...exprIssues.map((i) => ({
      line: i.pos.line,
      column: i.pos.column,
      message: i.message,
      ...(i.hint ? { hint: i.hint } : {}),
      ...(i.code ? { code: i.code } : {}),
      ...(i.params ? { params: i.params } : {}),
    })),
    ...structural,
  );

  /* ── ③ helper 引用（名字 / 参数 / 返回类型） ── */
  out.push(...helperRefIssues(body, ctx, startPos));

  /*
   * 多文件包里，模板正文来自某个 `.prompt` 文件 —— 把 `startPos.file`
   * 补到每条还没有 file 的诊断上，报错才能指回那个文件。
   * 已带 file 的（如 checkTemplate 结构诊断）不覆盖。
   */
  if (startPos.file !== undefined) {
    const file = startPos.file;
    return out.map((i) => (i.file !== undefined ? i : { ...i, file }));
  }

  return out;
}

/* ══════════════ helper 引用 ══════════════ */

/**
 * 检查模板里的每一个 helper 调用。
 *
 * ## 三类问题
 *
 *   ① **名字未注册** —— 拼错了（`len2`）。这是最容易漏到线上的：
 *      编译通过、z3 通过、模板类型检查也通过（推不出类型只是不报），
 *      直到第一次渲染那个节点才崩。
 *   ② **实参过多** —— helper 只声明 N 个位置参数且无变长参数。
 *   ③ **实参类型不符** —— 形参要 array，传了 object（会被静默渲染成空串）。
 *
 * ## 为什么"推不出类型"不算错
 *
 * `typeOf` 对复杂表达式会返回 null（保守）。那种情况跳过 ——
 * 宁可漏报，也不要因为「类型推导能力不足」而误报用户写对了的东西。
 */
function helperRefIssues(
  body: string,
  ctx: TemplateCheckContext,
  startPos: Pos,
): TemplateCheckIssue[] {
  const out: TemplateCheckIssue[] = [];

  for (const call of templateHelperCalls(body)) {
    /*
     * **语言内建函数**（`len` / `subsetOf`）不在 helper 注册表里 ——
     * 它们是语言的一部分，任何模板都能用，不需要注册。
     * 参数类型由 `builtin.checkArgs` 负责（编译期已在内建表里声明）。
     */
    const builtin = getBuiltinFn(call.helper);
    if (builtin) {
      /* 参数个数 + 类型都按内建声明校验 */
      const argTypes: FieldType[] = [];
      let unknownArg = false;
      for (const arg of call.args) {
        const t = arg.field ? ctx.fieldType(arg.field) : null;
        if (!t) { unknownArg = true; break; }
        argTypes.push(t);
      }
      if (!unknownArg) {
        const bad = builtin.checkArgs(argTypes);
        if (bad) {
          out.push({
            line: startPos.line + (call.pos?.line ?? 1) - 1,
            column: call.pos?.column ?? startPos.column,
            message: bad,
            code: "builtin-arg-invalid",
            params: { fn: call.helper, detail: bad },
          });
        }
      }
      continue;
    }

    /*
     * **prompt 函数**（`promptfn`）—— 有声明类型，按位置校验实参。
     */
    const pf = ctx.promptFns?.get(call.helper);
    if (pf) {
      if (call.args.length !== pf.params.length) {
        out.push({
          line: startPos.line + (call.pos?.line ?? 1) - 1,
          column: call.pos?.column ?? startPos.column,
          message: `promptfn ${call.helper} 需要 ${pf.params.length} 个参数，模板传了 ${call.args.length} 个`,
        });
      } else {
        call.args.forEach((arg, i) => {
          if (!arg.field) return; /* 子表达式：跳过（推不出） */
          const got = ctx.fieldType(arg.field);
          const want = pf.params[i]!;
          if (got && !sameShape(ignoreNullishField(got), ignoreNullishField(want))) {
            out.push({
              line: startPos.line + (call.pos?.line ?? 1) - 1,
              column: call.pos?.column ?? startPos.column,
              message: `promptfn ${call.helper} 的第 ${i + 1} 个参数类型不符`,
              hint: `要 ${fieldKindName(want)}，实际是 ${fieldKindName(got)}。`,
              code: "template-promptfn-arg-type",
              params: { fn: call.helper, index: i + 1, want: fieldKindName(want), got: fieldKindName(got) },
            });
          }
        });
      }
      continue;
    }

    /*
     * **宏（`prompt_macro`）** —— 纯文本替换，不是 helper。
     *
     * 它没有类型声明（不需要），渲染时由 `checkTemplate` 展开宏体、
     * 逐个检查宏体里的插值。所以这里**不报未知名字**，直接放行。
     *
     * 早先漏了这一条：宏能通过解析、也能正常渲染，但检查阶段会报
     * 「未知函数或 helper」—— 只要有人真的调用宏就编译不过。
     * （`reply_planned.flow` 里的 4 个宏恰好都没有调用点，才一直没暴露。）
     */
    if (ctx.macros?.has(call.helper)) continue;

    /*
     * **数组高阶函数**（map/filter/sortBy/count/findFirst）不是 helper，
     * 但有内建类型推导（`typeOfAst` 的 `inferArrayFnType`）—— 放行，
     * 不报「未知函数」，类型由模板类型检查（exprType）负责。
     */
    if (getArrayFn(call.helper)) continue;

    const types = helperTypeOf(call.helper).unwrapOr(helperTypesAll().get(call.helper));

    if (!types) {
      /*
       * `if` / `for` 不会出现在这里 —— 它们是模板块标签，
       * 由 `parseTemplate` 解析成独立节点。能到这里的只有 `${name(...)}`。
       */
      out.push({
        line: startPos.line + (call.pos?.line ?? 1) - 1,
        column: call.pos?.column ?? startPos.column,
        message: `未知函数或 helper：${call.helper}`,
        hint: `可用的名字见 helperNames()；自定义用 defineHelper 注册。`,
        code: "helper-unknown",
        params: { fn: call.helper },
      });
      continue;
    }

    /* 实参个数 */
    for (const arg of call.args) {
      const want = types.args[arg.index] ?? types.rest;
      if (!want) {
        out.push({
          line: startPos.line + (call.pos?.line ?? 1) - 1,
          column: call.pos?.column ?? startPos.column,
          message: `${call.helper} 只声明了 ${types.args.length} 个参数，模板传了 ${call.args.length} 个`,
          hint: types.rest ? undefined : "把它声明成变长（rest）或多传的参数没用。",
          code: "helper-arg-count",
          params: { fn: call.helper, want: types.args.length, got: call.args.length },
        });
        break;
      }
    }

    /*
     * 实参类型 —— 只校验「实参是字段路径」这一层。
     *
     * 子表达式（`${join(len(x))}`）的类型要递归推导，那部分由
     * `typeOf` 负责；这里只抓最常见的一种错：
     * 直接把一个类型不符的字段当实参传进去。
     */
    for (const arg of call.args) {
      if (arg.field === null) continue;
      const want = types.args[arg.index] ?? types.rest;
      if (!want) continue;

      const wantType = fromZod(want);
      if (!wantType) continue;

      const got = ctx.fieldType(arg.field);
      if (!got) continue;

      /*
       * **结构兼容**，不是形状相等。
       *
       * helper 收到的是运行期真实数据，而 zod object 默认 **strip**：
       * 多出来的键会被丢弃、不报错。所以「传进来的对象字段更多」是安全的。
       *
       * 早先用 `sameShape`（要求字段集合完全一致）会把这种正常情况判成
       * 类型不符 —— 两块独立定义的 schema 很难逐字相同。
       */
      if (!accepts(got, wantType)) {
        out.push({
          line: startPos.line + (call.pos?.line ?? 1) - 1,
          column: call.pos?.column ?? startPos.column,
          message: `${call.helper} 的第 ${arg.index + 1} 个参数类型不符`,
          hint: `要 ${fieldKindName(wantType)}，实际是 ${fieldKindName(got)}（${arg.field}）。`,
          code: "helper-arg-type",
          params: { fn: call.helper, index: arg.index + 1, want: fieldKindName(wantType), got: fieldKindName(got) },
        });
      }
    }
  }

  return out;
}

/* ══════════════ 表达式类型 / 条件语义 ══════════════ */

/** 模板插值里一段代码的类型。推不出返回 null。 */
function templateExprType(
  code: string,
  env: Readonly<Record<string, { readonly name: string; readonly raw?: unknown }>>,
  ctx: TemplateCheckContext,
  aliases: ReadonlyMap<string, FieldType>,
  exprIssues?: { pos: Pos; message: string; hint?: string; code?: import("./i18n.js").ErrorCode; params?: Readonly<Record<string, string | number>> }[],
): FieldType | null {
  const parsed = parseExprCode(code);
  if (parsed.isErr()) return null;
  return exprType(parsed.value, env, ctx, aliases, exprIssues);
}

/**
 * **对 AST 节点求类型**（不经过源码字符串）。
 *
 * `checkCondExpr` 拿到的是 `Expr` 而不是源码，所以需要这一层。
 * 与 `templateExprType` 共享同一份类型推导，避免两套逻辑。
 */
function exprType(
  e: Expr,
  env: Readonly<Record<string, { readonly name: string; readonly raw?: unknown }>>,
  ctx: TemplateCheckContext,
  aliases: ReadonlyMap<string, FieldType>,
  /**
   * 类型诊断收集器。不传则丢弃。
   *
   * **调用方必须传**，否则 `x + 1`（x 是 str）这类错误会被静默忽略。
   */
  exprIssues: { pos: Pos; message: string; hint?: string; code?: import("./i18n.js").ErrorCode; params?: Readonly<Record<string, string | number>> }[] = [],
): FieldType | null {
  const typeOfField = (path: string): FieldType | null => {
    const seg = path.split(".")[0]!;

    /* 局部变量（`for` 绑定） */
    const local = env[seg];
    if (local) {
      /*
       * **优先用 `raw`（真实 FieldType）**，而不是 `name`（可读名）。
       *
       * `for item in xs` 把 item 绑成 { name: elem.kind, raw: elem }。若只用
       * name（如 "object"），`nameToFieldType("object")` 会丢失字段结构 →
       * `item.strategies` 推不出类型 → 内层 filter 的 for 容器无法解析。
       * 与 `expr-type.ts` 的 typeOfField 口径一致：raw 优先。
       */
      const base = (local.raw as FieldType | undefined) ?? nameToFieldType(local.name);
      return base ? typeAtPath(base, path.split(".").slice(1).join(".")) : null;
    }

    /* `.format` 别名 */
    const alias = aliases.get(seg);
    if (alias) return typeAtPath(alias, path.split(".").slice(1).join("."));

    /* 全局字段 */
    return ctx.fieldType(path);
  };

  const helperRet = (name: string): FieldType | null => {
    /* prompt 函数优先：返回类型已知 */
    const pf = ctx.promptFns?.get(name);
    if (pf) return pf.ret;
    const ht = helperTypeOf(name).unwrapOr(helperTypesAll().get(name));
    return ht ? fromZod(ht.returns) : null;
  };

  const t = typeOfAst(
    e,
    typeOfField,
    helperRet,
    env,
    aliases,
    /*
     * **类型错误必须上报**。
     *
     * 早先这里不传 report，于是 `x + 1`（x 是 str）这类错误被静默丢弃 ——
     * `checkTemplate` 只查「插值类型能不能推出」，查不出这个。
     * 现在把诊断收集进 `exprIssues`，由调用方合并进问题列表。
     */
    (pos, message, hint, code, params) => {
      exprIssues.push({ pos, message, ...(hint ? { hint } : {}), ...(code ? { code } : {}), ...(params ? { params } : {}) });
    },
  );
  return t ? narrowDerived(t) : null;
}

/**
 * 模板 `${if cond}` 的语义检查。
 *
 * ## 与 flow 的 `if` 走**同一条**路径
 *
 * 早先这里是 `Expr → Cond → checkCond`，转换失败就 `return []`
 * —— 于是 `len(x) > 0`、`a + b > 5` 这类条件**整条语义检查被跳过**。
 *
 * 现在直接调 `checkCondExpr`，不经过 `Cond`，**没有任何跳过分支**。
 * 类型推不出来时只跳过「这一项的判定」（那属于类型错误，由 typeOf 报），
 * 而不是跳过整个条件。
 */
function templateCondIssues(
  code: string,
  env: Readonly<Record<string, { readonly name: string; readonly raw?: unknown }>>,
  ctx: TemplateCheckContext,
  aliases: ReadonlyMap<string, FieldType>,
): { message: string; hint?: string; code?: import("./i18n.js").ErrorCode; params?: Readonly<Record<string, string | number>> }[] {
  const parsed = parseExprCode(code);
  if (parsed.isErr()) return [];

  /*
   * 不在这里预判 bool —— `checkCondExpr` 统一处理（含裸 bool 字段）。
   *
   * 早先这里对「非 isBoolExpr」直接报错，于是 `if input.blocked`
   * （裸 bool 字段）被误报 —— 那是合法且最常用的写法。
   *
   * `checkCondExpr` 会：
   *   裸 bool 字段   → 放行
   *   裸非 bool 字段 → 报「必须是 bool」
   *   `a + b`        → 报「必须是 bool」
   */

  /*
   * 类型诊断与语义诊断都要收集 —— 两者都是「条件的问题」，
   * 不能因为一个是「推不出类型」就丢掉另一个。
   */
  const typeIssues: { pos: Pos; message: string; hint?: string; code?: import("./i18n.js").ErrorCode; params?: Readonly<Record<string, string | number>> }[] = [];

  const semantic = checkCondExpr(parsed.value, {
    typeOf: (e) => exprType(e, env, ctx, aliases, typeIssues),
  });

  return [
    ...typeIssues.map((i) => ({ message: i.message, ...(i.hint ? { hint: i.hint } : {}), ...(i.code ? { code: i.code } : {}), ...(i.params ? { params: i.params } : {}) })),
    ...semantic.map((i) => ({ message: i.message, ...(i.hint ? { hint: i.hint } : {}), ...(i.code ? { code: i.code } : {}), ...(i.params ? { params: i.params } : {}) })),
  ];
}


/* ══════════════ 小工具 ══════════════ */

function isScalarField(t: FieldType): boolean {
  return (
    t.kind === "str" || t.kind === "int" || t.kind === "float" || t.kind === "bool" || t.kind === "enum"
  );
}

/**
 * `got` 能否**充当** `want`（结构兼容，宽进）。
 *
 * 与 `sameShape` 的区别：对象允许「多字段」（zod 会 strip 掉多余的），
 * 也允许可空宽松（null 交给 helper 自己兜）。数组递归比较元素。
 *
 * 为什么不用 `sameShape`：helper 的入参 schema 和上游产出的 schema
 * 通常来自**两块独立的定义**，形状很少逐字相同。严格相等会把正常的
 * 调用判成错误（实测踩过：`upcomingBlocks(courses)`）。
 */
function accepts(got: FieldType, want: FieldType): boolean {
  /* 可空永远接受（helper 内部要自己处理 null） */
  if (got.nullish === true) return true;

  if (want.kind !== got.kind) {
    /*
     * 数值互通：int 可以当 float 用。
     * 其余 kind 不同一律不接受（str vs int、array vs object 必须报）。
     */
    const numeric = (k: string) => k === "int" || k === "float";
    return numeric(want.kind) && numeric(got.kind);
  }

  /*
   * ## 只校验「大形状」，不校验对象内部字段
   *
   * helper 的入参声明通常是「它用到的那部分数据的完整 schema」，而实际
   * 传进来的是上游节点的产出 —— 两块独立定义，字段集几乎不可能一致。
   *
   * 实测踩过：`upcomingBlocks(courses)` 的声明写了整个 `ZCourseData`
   * （13 个字段），而 `course.bundle` 只产出 3 个字段；helper 实现里
   * 只读 `coursePlans`，所以调用**完全正常**。
   *
   * 严格比对字段集会把这个正常调用判成错误，而且改起来很别扭 ——
   * 要么让上游多产出用不到的字段，要么把 helper 声明改成 `unknown`
   * （那又丢掉了类型检查）。
   *
   * 折中：**校验 kind 这一层**。
   *
   *   `join(x)` 里 x 必须是数组      ← 抓得住（array vs object/str）
   *   `fmtDate(x)` 里 x 必须是字符串  ← 抓得住
   *   数组元素是对象 vs 字符串        ← 抓得住
   *   对象内部少了某个键              ← 不抓（helper 自己兜）
   *
   * 丢失的只是「对象内部字段级」的精度，换来的是不误报。
   */
  if (want.kind === "array" && got.kind === "array") {
    return accepts(got.items, want.items);
  }
  return true;
}

/**
 * zod schema → FieldType（helper 声明的 args / returns）。
 *
 * helper 的签名是 zod，而类型检查用 FieldType —— 这里做一次转换。
 * 转换失败返回 null（该 helper 用 z.any() 之类，跳过类型校验）。
 */
function fromZod(schema: unknown): FieldType | null {
  return zodToFieldType(schema as z.ZodType, "output");
}
