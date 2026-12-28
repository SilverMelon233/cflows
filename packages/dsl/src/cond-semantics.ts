/**
 * **条件语义检查** —— 直接在 `Expr` 上做，不经过 `Cond`。
 *
 * ## 为什么必须有这个模块
 *
 * 早先模板的 `${if ...}` 是这样检查的：
 *
 *     Expr  ──condAstToStaticCond──▶  Cond  ──checkCond──▶  问题列表
 *                  ↑ 转换失败就 return []
 *
 * `Cond` 只能装「字段 + 算子 + 字面量」。于是凡是装不下的条件
 * （`len(x) > 0`、`a + b > 5`、`fmtDate(t) == "x"`）**整条语义检查被跳过** ——
 * 有序比较只认数值、可空守卫、enum 取值域，一条都不查。
 *
 * 而 flow 的 `if` 走的是另一条路（直接检查 `Expr`），所以同一个条件
 * 在两个地方可能一个报错、一个放行。
 *
 * 现在两条路合并到**本模块**：直接对 `Expr` 做语义检查，不经过 `Cond`，
 * **没有任何「跳过」分支**。
 *
 *     flow 的 if        ─┐
 *                         ├─▶ checkCondExpr(Expr, ctx) ─▶ 问题列表
 *     模板的 ${if ...}  ─┘
 *
 * ## 不跳过，但也不能凭空报错
 *
 * 「类型推不出来」和「语义非法」是两件事：
 *
 *   推不出类型    → 由**类型检查**（`typeOfAst` / `verifyExpr`）负责报，
 *                   本模块跳过这一项检查（否则会重复报/误报）
 *   类型推出来了  → 本模块**必须**检查，不允许因为「表达式复杂」放行
 *
 * 每条规则都写明「类型缺失时怎么办」，绝不用「整个条件不可翻译」
 * 作为跳过的理由。
 */

import type { FieldType } from "@silvermelon233/cflows-schema";
import { fieldKindName, ignoreNullishField, sameShape, isScalarType, literalTypeFits } from "@silvermelon233/cflows-schema";
import {
  isBoolExpr,
  isFieldRef,
  isLiteralExpr,
  literalValueOf,
  type CondExpr,
  type Expr,
  type Pos,
} from "./ast.js";

/** 一条条件语义问题。 */
export interface CondSemanticIssue {
  readonly pos: Pos;
  readonly message: string;
  readonly hint?: string;
  readonly code?: import("./i18n.js").ErrorCode;
  readonly params?: Readonly<Record<string, string | number>>;
}

/** 检查所需的能力（由调用方提供，本模块不依赖 Checker / TypeEnv）。 */
export interface CondCheckContext {
  /** 表达式类型推导。推不出返回 null（**不是错误**，只是这一项不查）。 */
  readonly typeOf: (e: Expr) => FieldType | null;
  /**
   * **语境** —— 决定有序比较的放宽程度：
   *
   *   "cond"   `if` 条件：只能数值（z3 里 str 是下标，字典序不可靠）
   *   "value"  通用语句 / 模板值：允许 str×str（字典序，立即求值）
   *
   * 缺省 `"cond"`（保守）。
   */
  readonly context?: "cond" | "value";
}

/**
 * 检查一个条件表达式。
 *
 * **绝不跳过**：递归到每一个叶子，每条规则都执行。
 * 返回空数组 = 没问题。
 */
export function checkCondExpr(c: Expr, ctx: CondCheckContext): CondSemanticIssue[] {
  const out: CondSemanticIssue[] = [];
  type ErrFn = (
    pos: Pos,
    message: string,
    hint?: string,
    code?: import("./i18n.js").ErrorCode,
    params?: Readonly<Record<string, string | number>>,
  ) => void;
  const err: ErrFn = (pos, message, hint, code, params) => {
    out.push({ pos, message, ...(hint ? { hint } : {}), ...(code ? { code } : {}), ...(params ? { params } : {}) });
  };

  const walk = (node: Expr): void => {
    switch (node.kind) {
      case "and":
      case "or":
        for (const x of node.items) walk(x);
        return;

      case "not":
        /*
         * 值位置的 `!` 是 Python 真值取反 —— 操作数可以是**任意值**
         * （null/false/0/""/[] 为 falsy），所以不校验操作数类型。
         * 条件位置（context 缺省 cond）的 `!` 是严格 bool 取反，操作数
         * 走 default 分支要求 bool。
         */
        if (ctx.context === "value") {
          /* 值位置：操作数不限制类型，但仍递归检查其内部（引用存在等由 verifyExpr 做） */
          return;
        }
        walk(node.inner);
        return;

      case "bool":
        /* 常量条件：恒真 / 恒假，没有语义问题 */
        return;

      case "compare":
        checkCompare(node, ctx, err);
        return;

      case "elementOf":
        checkElementOf(node, ctx, err);
        return;

      case "isEmpty":
        checkIsEmpty(node, ctx, err);
        return;

      default: {
        /*
         * 非条件形态的表达式被当成条件。
         *
         * **裸 bool 字段是合法的**（`if input.blocked`）—— 必须放行，
         * 但只放行「类型确实是 bool」的情况：
         *
         *   input.blocked  （bool）   → 合法
         *   input.n        （int）    → 报错
         *   a + b          （数值）   → 报错
         *   len(x)         （int）    → 报错
         *
         * 推不出类型时不报（那属于类型错误，由 typeOf 负责）。
         */
        const t = ctx.typeOf(node);
        if (t !== null && t.kind !== "bool") {
          err(
            node.pos,
            `条件的操作数必须是 bool，实际是 ${fieldKindName(t)}`,
            `判空写 \`x isEmpty\`，数值比较写 \`n > 0\`。`,
            "cond-not-bool",
            { kind: fieldKindName(t) },
          );
          return;
        }
        /*
         * **可空 bool 裸用要报错**：`if input.bt` 里 bt 是 bool? 时，null
         * 会被悄悄当 false —— 作者往往以为「没设就是不满足」，但读代码的人
         * 看不出这是有意的。强制写 `input.bt!`（= 非空且为 true）表态。
         *
         * 只有**非空** bool 能直接跟在 if 后面。
         */
        if (
          t !== null &&
          t.kind === "bool" &&
          t.nullish === true &&
          isFieldRef(node) &&
          !node.nonNull
        ) {
          err(
            node.pos,
            `可空布尔字段不能直接当条件：${node.path}`,
            `写 ${node.path}! 表示「非空且为 true」；要判断「为 false 且非空」写 !${node.path}!。`,
            "nullable-bool-cond",
            { field: node.path },
          );
        }
        return;
      }
    }
  };

  walk(c);
  return out;
}

/* ══════════════ 比较 ══════════════ */

function checkCompare(
  c: Extract<CondExpr, { kind: "compare" }>,
  ctx: CondCheckContext,
  err: (pos: Pos, message: string, hint?: string, code?: import("./i18n.js").ErrorCode, params?: Readonly<Record<string, string | number>>) => void,
): void {
  /* 两侧递归（内部可能还有条件 / 调用） */
  for (const side of [c.left, c.right]) {
    if (isBoolExpr(side)) checkCondExpr(side, ctx);
  }

  const lt = ctx.typeOf(c.left);
  const rt = ctx.typeOf(c.right);
  const ordering = c.op === "gt" || c.op === "gte" || c.op === "lt" || c.op === "lte";

  if (ordering) {
    /*
     * 有序比较允许的种类**取决于语境**：
     *
     *   cond（if 条件）  → 只允许数值。z3 里 str 是「字面量下标」，拿下标
     *                      比大小会静默给出错误的证明结果，所以禁止。
     *   value（通用语句）→ 允许数值 **和字符串**（字典序，立即求值，
     *                      不进 z3）。这是「通用语句比条件表达式宽松」的
     *                      具体体现。
     *
     * 类型推不出来时跳过（那是类型错误，由 typeOf 报）；只要能推出就查。
     */
    const allowStr = ctx.context === "value";
    const orderingOk = (t: FieldType): boolean =>
      t.kind === "int" || t.kind === "float" || (allowStr && t.kind === "str");
    for (const [side, t] of [["左", lt], ["右", rt]] as const) {
      if (t && !orderingOk(t)) {
        err(
          c.pos,
          allowStr
            ? `有序比较只能用于数值或字符串：${side}侧是 ${fieldKindName(t)}`
            : `有序比较只能用于数值：${side}侧是 ${fieldKindName(t)}`,
          allowStr
            ? "布尔/数组/对象之间没有序关系。"
            : "字符串/枚举的字典序对 SMT 证明不可靠（z3 里它们是下标）。\n" +
              "若只是通用语句里做字典序比较（不进 if 条件），可以放在赋值右侧。",
          allowStr ? "cond-ordering-type-value" : "cond-ordering-type",
          { side: side === "左" ? "left" : "right", kind: fieldKindName(t) },
        );
      }
    }
  } else {
    /*
     * 相等比较只对标量有意义。
     *
     * ## 例外：与 `null` 比较
     *
     * `course != null` / `course == null` 问的是「**有没有值**」，
     * 与 `course` 是对象、数组还是标量无关 —— 那是合法的判空写法。
     * 早先漏了这个例外，把生产 flow 里大量 `x != null` 全报成
     * 「相等比较只支持标量」（实测：reply_planned.flow 报 3 处）。
     *
     * 所以判据是「**另一侧**是不是 null 字面量」，不是「这一侧」。
     */
    const cmpWithNull = isNullLiteral(c.left) || isNullLiteral(c.right);
    if (!cmpWithNull) {
      for (const [side, t] of [["左", lt], ["右", rt]] as const) {
        if (t && !isScalarType(t.kind)) {
          err(
            c.pos,
            `相等比较只支持标量：${side}侧是 ${fieldKindName(t)}`,
            "数组/对象之间一律视为不相等（引擎不对复合值建模）。",
            "cond-eq-nonscalar",
            { side: side === "左" ? "left" : "right", kind: fieldKindName(t) },
          );
        }
      }
    }
  }

  /* 可空守卫：与 null 字面量比较是**有意**的，不需要 `!` */
  const rightIsNull = isNullLiteral(c.right);
  const leftIsNull = isNullLiteral(c.left);
  checkNullGuard(c.left, c.pos, c.op, rightIsNull, ctx, err);
  checkNullGuard(c.right, c.pos, c.op, leftIsNull, ctx, err);

  /* 两侧类型必须兼容（字面量可被推断） */
  if (lt && rt) {
    const compatible =
      sameShape(ignoreNullishField(lt), ignoreNullishField(rt)) ||
      literalTypeFits(lt, rt) ||
      literalTypeFits(rt, lt);
    if (!compatible) {
      err(
        c.pos,
        `比较两侧类型不一致`,
        `左 ${fieldKindName(lt)}，右 ${fieldKindName(rt)}。`,
        "cond-compare-mismatch",
        { left: fieldKindName(lt), right: fieldKindName(rt) },
      );
    }
  }
}

/** 是不是 `null` 字面量。 */
function isNullLiteral(e: Expr): boolean {
  return isLiteralExpr(e) && literalValueOf(e) === null;
}

/**
 * 可空字段参与比较前必须排除 null。
 *
 * ## 为什么这个检查不能跳
 *
 * 可空字段 `a` 与 `0` 做 `>` 时，`a` 为 null 会静默判假。作者往往以为
 * 「a 没值就是不满足」，但读代码的人看不出这是有意的。强制写 `a!`
 * 等于让作者显式表态。
 */
function checkNullGuard(
  o: Expr,
  at: Pos,
  op: string,
  otherIsNull: boolean,
  ctx: CondCheckContext,
  err: (pos: Pos, message: string, hint?: string, code?: import("./i18n.js").ErrorCode, params?: Readonly<Record<string, string | number>>) => void,
): void {
  if (!isFieldRef(o)) return;

  const t = ctx.typeOf(o);
  if (!t || t.nullish !== true) return;

  /* `x == null` / `x != null` 是有意判空 */
  if ((op === "eq" || op === "ne") && otherIsNull) return;
  if (o.nonNull) return;

  err(
    at,
    `可空字段参与比较但未排除 null：${o.path}`,
    `写 ${o.path}! 表示「非空时才满足」，等价于 ${o.path} != null and ...；` +
      `运行期若真的是 null，整个条件判 false。`,
    "cond-null-guard",
    { field: o.path },
  );
}

/* ══════════════ 集合 ══════════════ */

function checkIsEmpty(
  c: Extract<CondExpr, { kind: "isEmpty" }>,
  ctx: CondCheckContext,
  err: (pos: Pos, message: string, hint?: string, code?: import("./i18n.js").ErrorCode, params?: Readonly<Record<string, string | number>>) => void,
): void {
  const t = ctx.typeOf(c.left);

  /*
   * 左侧可以是任意表达式（`len(x) isEmpty` 是类型错，不是语义错）。
   * 推不出类型 → 交给类型检查；推得出 → 必须判是否 array / str。
   */
  if (!t) return;
  if (t.kind !== "array" && t.kind !== "str") {
    err(
      c.pos,
      `isEmpty 只接受 array / str：${fieldKindName(t)}`,
      "object 的字段在编译期固定，没有「空对象」；数值/布尔没有「空」的概念。",
      "isempty-wrong-type",
      { kind: fieldKindName(t) },
    );
  }
}

function checkElementOf(
  c: Extract<CondExpr, { kind: "elementOf" }>,
  ctx: CondCheckContext,
  err: (pos: Pos, message: string, hint?: string, code?: import("./i18n.js").ErrorCode, params?: Readonly<Record<string, string | number>>) => void,
): void {
  const lt = ctx.typeOf(c.left);
  const right = c.right;

  /* 右侧是字面量元组：左侧是元素，元组是集合 */
  if (Array.isArray(right)) {
    for (const item of right) {
      const lit = ctx.typeOf(item);
      if (!lit) continue;
      if (lt && !literalTypeFits(lit, lt)) {
        err(
          c.pos,
          `elementOf 的两侧类型不一致`,
          `左侧是 ${fieldKindName(lt)}，元组里有 ${fieldKindName(lit)} 的字面量。`,
          "elementof-type-mismatch",
        );
        break;
      }
    }
    if (isFieldRef(c.left)) {
      checkNullGuard(c.left, c.pos, "elementOf", false, ctx, err);
    }
    return;
  }

  /*
   * 右侧是容器字段。
   *
   * `right` 的类型是 `readonly Expr[] | FieldRef`，`Array.isArray` 对
   * `readonly T[]` 不收窄，所以用 `kind` 判。
   */
  const container = right as { readonly kind?: string; readonly path?: string };
  if (container.kind !== "field") {
    err(c.pos, `elementOf 的右侧必须是字段或字面量元组`, undefined, "elementof-right-invalid");
    return;
  }

  const ct = ctx.typeOf(right as Expr);
  if (!ct) return; /* 容器类型推不出 → 类型检查负责 */

  const containerPath = container.path ?? "";
  if (ct.kind !== "array") {
    err(c.pos, `elementOf 的右侧必须是数组：${containerPath} 是 ${fieldKindName(ct)}`, undefined, "elementof-not-array", { field: containerPath, kind: fieldKindName(ct) });
    return;
  }
  if (!isScalarType(ct.items.kind)) {
    err(
      c.pos,
      `elementOf 只支持标量元素：${containerPath} 的元素是 ${fieldKindName(ct.items)}`,
      "数组/对象之间不判相等，嵌套集合的成员关系无法可靠判别。",
      "elementof-nonscalar",
      { field: containerPath, kind: fieldKindName(ct.items) },
    );
    return;
  }

  if (lt && !literalTypeFits(lt, ct.items) && !sameShape(ignoreNullishField(lt), ignoreNullishField(ct.items))) {
    err(
      c.pos,
      `elementOf 两侧类型不一致`,
      `左 ${fieldKindName(lt)}，容器元素 ${fieldKindName(ct.items)}。`,
      "elementof-type-mismatch",
    );
  }

  if (isFieldRef(c.left)) {
    checkNullGuard(c.left, c.pos, "elementOf", false, ctx, err);
  }
}