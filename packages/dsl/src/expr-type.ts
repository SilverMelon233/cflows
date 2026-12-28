/**
 * **表达式类型推导** —— 不依赖 `Checker` 类。
 *
 * ## 为什么抽出来
 *
 * 同一个推导逻辑要被两处用：
 *
 *   flow 的 checker      推导赋值右侧 / 条件操作数的类型
 *   模板检查             推导 `${...}` 插值里表达式的类型
 *
 * 早先它是 `Checker` 的私有方法，于是模板检查只能挂在 checker 上
 * —— 模板这个「独立单元」就被嵌进了 flow 编译。抽成纯函数后，
 * 模板检查只依赖「字段类型查表函数 + helper 返回值查表函数」，
 * 可以脱离 flow 单独跑。
 *
 * ## 与 Checker 的关系
 *
 * Checker 调用它时传 `report` 收集诊断；模板检查传空实现，
 * 因为模板里的错误由 `checkTemplate` 统一报。
 */

import type { FieldType, DerivedType } from "@silvermelon233/cflows-schema";
import { fieldKindName, sameShape, typeAtPath, derivedAtPath, narrowDerived, getBuiltinFn, isDynamicRet } from "@silvermelon233/cflows-schema";
import { getArrayFn, collectProjFields, collectElemAliasFields, ELEM_ALIAS } from "./array-fns.js";
import { checkArrayItems, checkObjectKeys } from "./literal-shape.js";
import { toField } from "@silvermelon233/cflows-engine/spec";
import { getFunction } from "@silvermelon233/cflows-engine/spec";
import { isBoolExpr, type CondExpr, type Expr, type Pos } from "./ast.js";

/** 报告一条表达式类型问题。 */
export type ExprTypeReporter = (
  pos: Pos,
  message: string,
  hint?: string,
  code?: import("./i18n.js").ErrorCode,
  params?: Readonly<Record<string, string | number>>,
) => void;

/** 递归推导 `.flow` 表达式 AST 的类型。 */
export function typeOfAst(
  e: Expr | CondExpr,
  typeOfField: (path: string) => DerivedType | null,
  helperRet: (name: string) => FieldType | null,
  env: Readonly<Record<string, { readonly name: string; readonly raw?: unknown }>>,
  aliases: ReadonlyMap<string, FieldType>,
  /** 报告问题（编译期诊断）。不传 = 静默（模板独立检查时用）。 */
  report: ExprTypeReporter = () => {},
  /**
   * 类型变量合一（`++` 的元素类型对齐用）。
   *
   * flow 的 checker 传 `TypeEnv.unifyTypes`（能把 `array<?1>` 解成
   * `array<int>`）；模板检查没有 TypeEnv，就不传 —— 退化成 `sameShape`，
   * 对模板里几乎不会出现的「空数组参与拼接」够用。
   */
  unify?: (a: DerivedType, b: DerivedType) => { ok: true; type: DerivedType } | { ok: false; reason: string },
  /**
   * 建一个新的**类型变量**（空数组 / 空对象的元素类型待定）。
   *
   * `[] ++ [1,2,3]` 里左侧是空数组 —— 它的元素类型要靠右侧解出来，
   * 所以不能返回 null，而要返回 `array<?n>` 让后续合一绑定。
   *
   * 不传时退化成 null（模板检查没有 TypeEnv）。
   */
  newVar?: (key: string, origin: string) => DerivedType,
): DerivedType | null {
  /*
   * `bool` 既是值也是条件，类型都是 bool。
   *
   * 必须放在 `isCondExpr` 之前 —— 后者是 `v is CondExpr` 类型守卫，
   * 而 `CondExpr` 含 `BoolLitExpr`，先判会把它从 else 分支里排除掉。
   */
  if (e.kind === "bool") return { kind: "bool" };
  /* 其余条件表达式（比较 / 逻辑 / 集合）→ bool */
  if (isBoolExpr(e)) return { kind: "bool" };

  switch (e.kind) {
    case "string": return { kind: "str" };
    case "number": return Number.isInteger(e.value) ? { kind: "int" } : { kind: "float" };
    case "null": return null;
    case "proj":
      /*
       * `.field` 的类型 = 当前元素该字段的类型。但 typeOfAst 是**独立**推
       * 导、不知道「当前元素」是什么 —— 元素类型由数组函数（map/filter/…）
       * 的处理逻辑单独绑定。单独出现时推不出，返回 null。
       */
      return null;
    case "field": {
      /*
       * `for doc in docs` 里 `doc.refId` 的 `doc` 是局部变量。
       * 它的类型从 `env` 拿（名字 → 类型名），再沿路径下钻。
       */
      const seg = e.path.split(".")[0]!;
      const localType = env[seg];
      if (localType) {
        /* 用 raw 精确下钻（名字字符串可能是没法解析的内联结构） */
        const base = (localType.raw as FieldType | undefined) ?? nameToFieldType(localType.name);
        if (base) return typeAtPath(base, e.path.split(".").slice(1).join("."));
      }
      return typeOfField(e.path);
    }
    case "array": {
      /*
       * 空数组的元素类型**待定**，但不是「推不出」。
       *
       * 返回 `array<?n>`（类型变量），后续的 `++` / 另一分支赋值会把
       * `?n` 绑定到具体类型。返回 null 会让 `[] ++ [1,2,3]` 无从推导。
       */
      if (e.items.length === 0) {
        /*
         * key 必须**按位置稳定** —— 不动点迭代每轮都会重新求值这个
         * 表达式，必须拿到同一个类型变量，否则永远解不出。
         */
        const key = `arr:${e.pos.line}:${e.pos.column}`;
        return newVar ? { kind: "array", items: newVar(key, "array 的元素类型") } : null;
      }
      /*
       * 逐元素推导（不能只看第一个）——
       *   · 混合类型（`[1, "a"]`）要报「元素类型不一致」（见 literal-shape）
       *   · int / float 混用 → 结果按 float
       */
      const itemTypes: (DerivedType | null)[] = e.items.map((it) =>
        typeOfAst(it, typeOfField, helperRet, env, aliases, report, unify, newVar),
      );
      const typeAtIdx = new Map<Expr, FieldType | null>();
      e.items.forEach((it, i) => {
        const t = itemTypes[i] ?? null;
        typeAtIdx.set(it, t ? narrowDerived(t) : null);
      });
      const shapeIssue = checkArrayItems(e.items, (it) => typeAtIdx.get(it) ?? null, e.pos);
      if (shapeIssue) report(shapeIssue.pos, shapeIssue.message, shapeIssue.hint, shapeIssue.code, shapeIssue.params);
      const first = itemTypes[0] ?? null;
      if (!first) return null;
      /* 数值混用：int 与 float 共存 → 结果按 float */
      const items = itemTypes.some((t) => t?.kind === "float") ? { kind: "float" as const } : first;
      return { kind: "array", items };
    }
    case "object": {
      /*
       * 对象字面量 —— 字段集**必须完全确定**。
       *
       * 语言没有动态字典：`x = {}` 之后 `x.anything` 必须报错，
       * 而不是当成「任意键」。所以：
       *
       *   每个字段的类型都能推出 → 得到具体 object
       *   字段值推不出          → 该字段用**类型变量**占位
       *                           （不动点会把 `{a: []}` 的 ?n 解出来）
       *
       * 空对象 `{}` 得到 `object{}`（零个字段）—— 这不是「任意字典」，
       * 而是一个**没有任何字段**的对象，取任何键都会报错。
       * 与另一分支合并时由 `unify` 补全字段集。
       */
      /* 重复键：后者静默覆盖前者 —— 报错（见 literal-shape） */
      for (const issue of checkObjectKeys(e.fields)) {
        report(issue.pos, issue.message, issue.hint, issue.code, issue.params);
      }
      const fields: Record<string, DerivedType> = {};
      for (const f of e.fields) {
        const t = typeOfAst(f.value, typeOfField, helperRet, env, aliases, report, unify, newVar);
        if (t) {
          fields[f.key] = t;
          continue;
        }
        /* 字段值推不出（如 `{a: []}`）→ 用位置稳定的类型变量占位 */
        if (!newVar) return null;
        fields[f.key] = newVar(`obj:${e.pos.line}:${e.pos.column}:${f.key}`, `对象字段 ${f.key}`);
      }
      return { kind: "object", fields };
    }
    case "template": return { kind: "str" };
    case "attr": {
      /*
       * `expr.field` —— 在已求值的结果上取字段。
       *
       * 结果类型 `T?`：中间任意一步为 null 就取不到。
       */
      const t = typeOfAst(e.target, typeOfField, helperRet, env, aliases, report, unify, newVar);
      if (!t) return null;
      const inner = derivedAtPath(t, e.field);
      if (!inner) return null;
      return inner.kind === "typevar" ? inner : { ...inner, nullish: true };
    }

    case "index": {
      /*
       * `arr[i]` —— 结果类型 `T?`。
       *
       * 索引**永远可能取不到**（越界 / arr 为 null），所以是可空的。
       * 只有 array 能索引；map 请用字段访问 `m.key`。
       */
      const t = typeOfAst(e.target, typeOfField, helperRet, env, aliases, report, unify, newVar);
      if (!t) {
        report(e.pos, `索引的目标无法解析`, e.target.kind === "field" ? e.target.path : undefined, "index-target-unparsable");
        return null;
      }
      if (t.kind !== "array") {
        report(
          e.pos,
          `只有数组能用 \`[]\` 索引`,
          `实际是 ${fieldKindName(t)}`,
          "index-not-array",
          { kind: fieldKindName(t) },
        );
        return null;
      }
      /* 下标必须是数值 */
      const idx = typeOfAst(e.index, typeOfField, helperRet, env, aliases, report, unify, newVar);
      if (idx && idx.kind !== "int" && idx.kind !== "float") {
        report(e.pos, `数组下标必须是数值`, `实际是 ${fieldKindName(idx)}`, "index-not-number", { kind: fieldKindName(idx) });
      }
      const items = t.items;
      return items.kind === "typevar" ? items : { ...items, nullish: true };
    }

    case "slice": {
      /*
       * `arr[a:b]` —— 结果类型 `array<T>`（**非可空**）。
       *
       * 越界 / 空范围 / arr 为 null 都返回 `[]`，所以永远有值。
       * 只有 array 支持切片（map 没有顺序）。
       */
      const t = typeOfAst(e.target, typeOfField, helperRet, env, aliases, report, unify, newVar);
      if (!t) {
        report(e.pos, `切片的目标无法解析`, undefined, "slice-target-unparsable");
        return null;
      }
      if (t.kind !== "array") {
        report(
          e.pos,
          `只有数组能切片`,
          `实际是 ${fieldKindName(t)}`,
          "slice-not-array",
          { kind: fieldKindName(t) },
        );
        return null;
      }
      for (const bound of [e.start, e.end]) {
        if (!bound) continue;
        const b = typeOfAst(bound, typeOfField, helperRet, env, aliases, report, unify, newVar);
        if (b && b.kind !== "int" && b.kind !== "float") {
          report(e.pos, `切片下标必须是数值`, `实际是 ${fieldKindName(b)}`, "slice-not-number", { kind: fieldKindName(b) });
        }
      }
      return { kind: "array", items: t.items };
    }

    case "concat": {
      /*
       * `<>` 只能拼字符串，`++` 只能拼数组。
       *
       * ## 为什么两侧类型必须完全一致（尤其 `++`）
       *
       * `array<int> ++ array<str>` 若放行，结果类型该是什么？
       * 无论选哪个，都会有一侧元素被静默当成另一种类型 —— 那是隐式转换。
       *
       * 所以要求**元素类型完全一致**（`sameShape`，含 enum 取值集合）。
       */
      const l = typeOfAst(e.left, typeOfField, helperRet, env, aliases, report, unify, newVar);
      const r = typeOfAst(e.right, typeOfField, helperRet, env, aliases, report, unify, newVar);

      if (!l || !r) {
        report(e.pos, `拼接的操作数类型无法解析`, `左侧 ${l ? fieldKindName(l) : "未知"}，右侧 ${r ? fieldKindName(r) : "未知"}`, "concat-unparsable");
        return null;
      }

      if (e.op === "<>") {
        /* 字符串拼接 */
        if (l.kind !== "str" || r.kind !== "str") {
          report(
            e.pos,
            `\`<>\` 只能拼接字符串`,
            `两侧都是 str 才能用 \`<>\`（实际 ${fieldKindName(l)} 与 ${fieldKindName(r)}）。数组请用 \`++\`。`,
            "concat-not-str",
            { got: fieldKindName(l) },
          );
          return null;
        }
        return { kind: "str" };
      }

      /* 数组拼接：两侧都必须是数组，且元素类型一致 */
      if (l.kind !== "array" || r.kind !== "array") {
        report(
          e.pos,
          `\`++\` 只能拼接数组`,
          `两侧都是 array 才能用 \`++\`（实际 ${fieldKindName(l)} 与 ${fieldKindName(r)}）。字符串请用 \`<>\`。`,
          "concat-not-array",
          { got: fieldKindName(l) },
        );
        return null;
      }
      /*
       * 元素类型必须一致 —— 这里正是**类型变量求解**的地方。
       *
       *     x = [];          →  x : array<?1>
       *     y = x ++ [1];    →  要求 ?1 与 int 一致 → ?1 := int
       *
       * 所以先尝试合一（会把未定变量绑到具体类型），再判形状。
       * 直接 `sameShape` 是不够的：`?1` 与 `int` 形状不同，会被误报成冲突。
       */
      if (unify) {
        const items = unify(l.items, r.items);
        if (!items.ok) {
          report(
            e.pos,
            "`++` 两侧的数组元素类型必须一致",
            `左侧是 ${fieldKindName(l.items)}，右侧是 ${fieldKindName(r.items)}` +
              `（${items.reason}）。`,
            "concat-elem-mismatch",
            { left: fieldKindName(l.items), right: fieldKindName(r.items) },
          );
          return null;
        }
        return { kind: "array", items: items.type };
      }
      /* 没有合一能力：退化成形状比较（模板检查用） */
      if (!sameShape(l.items, r.items)) {
        report(
          e.pos,
          "`++` 两侧的数组元素类型必须一致",
          `左侧是 ${fieldKindName(l.items)}，右侧是 ${fieldKindName(r.items)}。`,
          "concat-elem-mismatch",
          { left: fieldKindName(l.items), right: fieldKindName(r.items) },
        );
        return null;
      }
      return { kind: "array", items: l.items };
    }

    case "arith": {
      /*
       * 算术：结果恒为数值。
       *
       * 操作数必须都是数值 —— `"a" + 1` 这类在编译期就拒，
       * 与「`a > b` 只认数值」的规则一致。
       */
      const l = typeOfAst(e.left, typeOfField, helperRet, env, aliases, report, unify, newVar);
      const r = typeOfAst(e.right, typeOfField, helperRet, env, aliases, report, unify, newVar);
      const numeric = (t: DerivedType | null): boolean =>
        !!t && t.kind !== "typevar" && (t.kind === "int" || t.kind === "float");

      if (!numeric(l) && e.left.kind !== "number") {
        report(e.pos, `算术运算的左侧必须是数值`, `实际是 ${l ? fieldKindName(l) : "未知"}`, "arith-not-number", { side: "left", kind: l ? fieldKindName(l) : "?" });
      }
      if (!numeric(r) && e.right.kind !== "number") {
        report(e.pos, `算术运算的右侧必须是数值`, `实际是 ${r ? fieldKindName(r) : "未知"}`, "arith-not-number", { side: "right", kind: r ? fieldKindName(r) : "?" });
      }

      /*
       * 结果类型：
       *
       *   `//` / `%`  → 恒为 int（整除与取模不产生小数）
       *   `/`         → float（除非两边都是 int 且能整除，但静态分不清）
       *   `**`        → float（负指数会产生小数）
       *   其余        → 有 float 参与则 float，否则 int
       */
      if (e.op === "//" || e.op === "%") return { kind: "int" };
      const floatish =
        l?.kind === "float" || r?.kind === "float" || e.op === "/" || e.op === "**";
      return { kind: floatish ? "float" : "int" };
    }
    case "call": {
      /* 数组高阶函数：类型由「元素 + 谓词/投影」推出（见 inferArrayFnType） */
      if (getArrayFn(e.fn)) {
        return inferArrayFnType(e, typeOfField, helperRet, env, aliases, report, unify, newVar);
      }
      /*
       * 函数调用的类型，优先级：
       *   0. **内建函数**（`len` / `subsetOf`）—— 静态返回类型
       *   1. 注册函数的输出（单输出取唯一键，投影取指定键）
       *   2. helper 的 returns
       */
      const b = getBuiltinFn(e.fn);
      if (b) {
        /*
         * 无论返回类型是否动态，都**逐个推导实参类型** —— 这既为动态 ret
         * （`last(xs)`）提供输入，也让实参里的类型错误（如 `map(xs, .foo)`
         * 在标量数组上投影）通过 `report` 冒出来。早先静态 ret 直接返回，
         * 不递归实参 → 嵌套的数组函数错误被静默吞掉。
         */
        const argTypes = [...e.args]
          .sort((x, y) => Number(x.name) - Number(y.name))
          .map((a) => typeOfAst(a.value, typeOfField, helperRet, env, aliases, report, unify, newVar));

        const ret = b.ret;
        let base: FieldType | null;
        if (!isDynamicRet(ret)) {
          base = ret;
        } else {
          if (argTypes.some((t) => t === null)) return null;
          const narrowed = argTypes.map((t) => (t ? narrowDerived(t) : null));
          if (narrowed.some((t) => t === null)) return null;
          base = ret(narrowed as FieldType[]);
        }
        /* `last(x).field` —— 在内建返回类型上取字段 */
        if (base && e.project !== undefined) return typeAtPath(base, e.project);
        return base;
      }

      if (e.project !== undefined) {
        /*
         * 取字段只对 **helper** 成立（模板里 `${basic(p).city}`）。
         * 注册函数上的 `f(x).b` 由 checker 直接报错 —— 这里返回 null，
         * 不参与类型推导，避免报出第二条互相矛盾的诊断。
         */
        const h = helperRet(e.fn);
        if (h) return typeAtPath(h, e.project);
        return null;
      }
      const helper = helperRet(e.fn);
      if (helper) return helper;
      const spec = getFunction(e.fn).unwrapOr(null);
      if (!spec) return null;
      const keys = Object.keys(spec.outputs);
      if (keys.length !== 1) return null;
      const only = spec.outputs[keys[0]!];
      return only ? toField(only) : null;
    }
  }
}

/**
 * 数组高阶函数的类型推导。
 *
 * 元素类型来自第 0 参数组的 `items`；`.field` 的类型来自元素的 object 字段。
 * 返回类型按函数语义：
 *
 *   map         → array<fieldType>
 *   filter      → array<elem>     （原样）
 *   sortBy      → array<elem>     （原样）
 *   count       → int
 *   findFirst   → elem?           （可能找不到 → 可空）
 */
function inferArrayFnType(
  e: Extract<Expr, { kind: "call" }>,
  typeOfField: (path: string) => DerivedType | null,
  helperRet: (name: string) => FieldType | null,
  env: Readonly<Record<string, { readonly name: string; readonly raw?: unknown }>>,
  aliases: ReadonlyMap<string, FieldType>,
  report: ExprTypeReporter,
  unify: ((a: DerivedType, b: DerivedType) => { ok: true; type: DerivedType } | { ok: false; reason: string }) | undefined,
  newVar: ((key: string, origin: string) => DerivedType) | undefined,
): DerivedType | null {
  const sorted = [...e.args].sort((a, b) => Number(a.name) - Number(b.name));
  const arrExpr = sorted[0]?.value;
  const subExpr = sorted[1]?.value;
  if (!arrExpr || !subExpr) return null;

  const arrT = typeOfAst(arrExpr, typeOfField, helperRet, env, aliases, report, unify, newVar);
  if (!arrT || arrT.kind !== "array") {
    report(e.pos, `${e.fn} 的第一个参数必须是数组`, arrT ? `实际是 ${fieldKindName(arrT)}` : undefined, "array-fn-arg-not-array", { fn: e.fn });
    return null;
  }
  const elem = arrT.items;

  /*
   * 第 2 参是「作用在元素上」的谓词/投影：
   *   · object 元素 → 用 `.field` 投影（或 `it.field`）
   *   · **标量元素** → 只能用 `it`（元素自身）或字面量比较（`it != ""`）
   *
   * 这里先推结果类型。元素字段/`it` 的合法性由 checker 校验。
   */
  const isKey = e.fn === "map" || e.fn === "sortBy";

  /*
   * 把元素类型绑到「元素别名」上，供子表达式里的 `it` / `it.field` 解析。
   * 用一个临时 env 覆盖 `it`，传给 typeOfAst（不污染外层 env）。
   */
  const elemEnv = {
    ...env,
    [ELEM_ALIAS]: { name: fieldKindName(elem), raw: elem },
  };

  /** 求子表达式类型（带 `it` 绑定）。 */
  const subT = (): DerivedType | null =>
    typeOfAst(subExpr, typeOfField, helperRet, elemEnv, aliases, report, unify, newVar);

  /*
   * 元素字段合法性校验（**唯一一处** —— flow 与模板都经过这里）：
   *   object 元素 → `.field` 与 `it.field` 必须是元素真实字段
   *   **标量元素** → 不允许取字段（`.field` / `it.field`），只能用 `it`
   */
  const projFields = collectProjFields(subExpr);
  const itFields = collectElemAliasFields(subExpr);
  if (elem.kind === "object") {
    for (const field of [...projFields, ...itFields]) {
      if (!(field in elem.fields)) {
        report(
          subExpr.pos,
          `${e.fn} 里引用了元素不存在的字段：.${field}`,
          `元素有：${Object.keys(elem.fields).join(", ") || "（空）"}。`,
          "array-fn-unknown-field",
          { fn: e.fn, field },
        );
      }
    }
  } else if (projFields.length > 0 || itFields.length > 0) {
    report(
      subExpr.pos,
      `${e.fn} 的元素是 ${fieldKindName(elem)}，没有字段可投影`,
      `标量数组用元素别名 it：${e.fn}(xs, it != "")。`,
      "array-fn-no-proj",
      { fn: e.fn, kind: fieldKindName(elem) },
    );
  }

  if (isKey) {
    /* map/sortBy：投影类型。`.field` / `it.field` 取字段；`it`（map）取元素自身 */
    if (elem.kind === "object" && subExpr.kind === "proj") {
      const t = elem.fields[subExpr.field] ?? null;
      if (e.fn === "map") return t ? { kind: "array", items: t } : null;
      return arrT;
    }
    if (e.fn === "map") {
      /* `map(xs, it)`（或标量数组的投影）→ 逐元素取自身类型 */
      const t = subT();
      return t ? { kind: "array", items: t } : null;
    }
    /* sortBy 的投影类型不影响结果类型 */
    return arrT;
  }

  /* filter / count / findFirst / findIndex：第 2 参是谓词，结果类型固定 */
  if (e.fn === "count") return { kind: "int" };
  if (e.fn === "findIndex") return { kind: "int" };
  if (e.fn === "filter") return arrT;
  /* findFirst → elem? */
  return { ...(elem as object), nullish: true } as DerivedType;
}

/**
 * 类型名 → FieldType。
 *
 * 模板检查器在局部变量里传的是**可读类型名**（`str` / `array<str>`），
 * 因为 `template-render` 不想依赖引擎的 FieldType。这里把它转回来。
 */
export function nameToFieldType(name: string): FieldType | null {
  if (name === "str") return { kind: "str" };
  if (name === "int") return { kind: "int" };
  if (name === "float") return { kind: "float" };
  if (name === "bool") return { kind: "bool" };
  if (name.startsWith("array<") && name.endsWith(">")) {
    const inner = nameToFieldType(name.slice(6, -1));
    return inner ? { kind: "array", items: inner } : null;
  }
  if (name.startsWith("enum")) return { kind: "enum", values: [] };
  return null;
}
