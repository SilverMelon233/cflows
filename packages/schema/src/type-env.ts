/**
 * 统一的类型环境 —— 编译器式的「单一事实来源」。
 *
 * ## 为什么需要它
 *
 * 改造前同一个「字段是什么类型」有三份独立答案：
 *
 *   `dsl/checker.ts`       this.types        （`.flow` 源码层，唯一权威）
 *   `engine/compile.ts`    producers Map     （节点层，事后查 type-mismatch）
 *
 * 两张表各自演进，就会出现「checker 认为 x 是 int、编译期认为
 * x 是 str」—— 成熟编译器只有**一张**表，任何两处不一致立刻报错。
 *
 * 这个文件就是那张表。写入口只有一个 `declare()`，冲突检测集中在一处。
 *
 * ## 收敛结果怎么到运行期
 *
 * 运行期拿到的是从库里反序列化的 `StoredFlow`，没有源码、重跑不了
 * checker。所以 `lowerFlow` 把收敛后的表**冻结进 `StoredFlow.fieldTypes`**，
 * 运行期直接读 —— 不再有第二套推导。
 *
 * ## 算法：不动点迭代 + unification
 *
 * 成熟编译器的类型推导（Hindley-Milner 的 Algorithm W）做两件事：
 *
 *   ① **类型变量 + 合一**：`[]` 的元素类型先记成 `array<α>`，
 *      后面用到了再解开 α。这样 `x = []; y = x ++ [1]` 能推出 x 是 array<int>。
 *
 *   ② **不动点迭代**：反复跑直到类型表不再变化，因此**与语句顺序无关**。
 *      `y = x + 1; x = 1;` 也能推出 y 是 int。
 *
 * 本项目没有泛型函数、没有联合类型（FieldType 拒绝它们），所以是
 * HM 的**精简版**：只需要「一阶合一」（nil 类型变量与具体类型的统一），
 * 不需要 let-polymorphism 与 skolem 化。
 *
 * ## 收敛性
 *
 * 每个类型变量只会被推迟（pending）或绑定（bound）一次，且绑定后
 * 不再变回 pending。类型变量数量有限，所以每轮迭代要么绑定至少一个
 * 变量、要么整表不变 —— 迭代必然收敛（最多 n+1 轮，n = 类型变量数）。
 */

import { narrowDerived, type FieldType, type DerivedType, type TypeVar } from "./field-type.js";
import { fieldKindName } from "./field-types.js";
import { resolveFieldRef, derivedAtPath } from "./field-path.js";

/* ══════════════ 类型变量 ══════════════ */

/**
 * **推导期类型** `InferredType` = `DerivedType`（定义在 field-type.ts）。
 *
 * 这里保留 `InferredType` 这个名字给旧调用方；它现在就是递归的
 * `DerivedType`——容器里能装类型变量。存储层用的纯 `FieldType` 不受影响。
 */
export type InferredType = DerivedType;

export type { DerivedType, TypeVar } from "./field-type.js";

export function isTypeVar(t: InferredType): t is TypeVar {
  return (t as { kind?: string }).kind === "typevar";
}

/* ══════════════ 合一 ══════════════ */

export interface UnifyError {
  readonly left: string;
  readonly right: string;
  readonly reason: string;
}

/**
 * 两个类型是否可合一；可合一时返回合并后的类型。
 *
 * ## 规则
 *
 *   类型变量 α 与任意 T  →  α := T（再把 T 里的 α 解开）
 *   同 kind 的标量     →  通过
 *   array              →  元素类型递归合一
 *   object             →  字段集合必须相同，逐个合一
 *   enum               →  取值集合必须相同
 *   其它组合           →  失败
 *
 * ## nullish 的处理
 *
 * 可空性是**格的并（lub）**：非空 + 可空 = 可空。
 * 这不报错 —— 「一处非空、一处可能为空」在业务上是常见的，
 * 合并成可空是**正确且必要**的，与编译器的 join 语义一致。
 */
export function unify(
  a: InferredType,
  b: InferredType,
  resolve: (v: TypeVar) => InferredType,
): { ok: true; type: InferredType } | { ok: false; error: UnifyError } {
  const l = isTypeVar(a) ? resolve(a) : a;
  const r = isTypeVar(b) ? resolve(b) : b;

  /* 变量对变量：任意一方绑定到另一方 */
  if (isTypeVar(l) && isTypeVar(r)) {
    if (l.id === r.id) return { ok: true, type: l };
    return { ok: true, type: l };
  }
  if (isTypeVar(l)) return { ok: true, type: withNullish(r, nullishOf(r)) };
  if (isTypeVar(r)) return { ok: true, type: withNullish(l, nullishOf(l)) };

  /* 两边都是具体类型 */
  const nullish = nullishOf(l) || nullishOf(r);

  if (l.kind !== r.kind) {
    return {
      ok: false,
      error: {
        left: fieldKindName(l),
        right: fieldKindName(r),
        reason: `种类不同（${l.kind} vs ${r.kind}）`,
      },
    };
  }

  switch (l.kind) {
    case "str":
    case "int":
    case "float":
    case "bool":
      return { ok: true, type: withNullish({ kind: l.kind }, nullish) };

    case "enum": {
      const rr = r as Extract<DerivedType, { kind: "enum" }>;
      const same =
        l.values.length === rr.values.length &&
        l.values.every((v) => rr.values.includes(v));
      if (!same) {
        return {
          ok: false,
          error: {
            left: fieldKindName(l),
            right: fieldKindName(rr),
            reason: "枚举取值集合不同",
          },
        };
      }
      return { ok: true, type: withNullish({ kind: "enum", values: l.values }, nullish) };
    }

    case "array": {
      const rr = r as Extract<DerivedType, { kind: "array" }>;
      const inner = unify(l.items, rr.items, resolve);
      if (!inner.ok) return inner;
      return {
        ok: true,
        type: withNullish({ kind: "array", items: inner.type }, nullish),
      };
    }

    case "object": {
      const rr = r as Extract<DerivedType, { kind: "object" }>;
      const lk = Object.keys(l.fields);
      const rk = Object.keys(rr.fields);
      const missing = lk.filter((k) => !(k in rr.fields));
      const extra = rk.filter((k) => !(k in l.fields));
      if (missing.length > 0 || extra.length > 0) {
        return {
          ok: false,
          error: {
            left: fieldKindName(l),
            right: fieldKindName(rr),
            reason:
              missing.length > 0
                ? `右侧缺少字段 ${missing.join(", ")}`
                : `左侧缺少字段 ${extra.join(", ")}`,
          },
        };
      }
      const fields: Record<string, DerivedType> = {};
      for (const k of lk) {
        const u = unify(l.fields[k]!, rr.fields[k]!, resolve);
        if (!u.ok) {
          return {
            ok: false,
            error: {
              left: fieldKindName(l),
              right: fieldKindName(rr),
              reason: `字段 ${k} 不一致：${u.error.reason}（${u.error.left} vs ${u.error.right}）`,
            },
          };
        }
        fields[k] = u.type;
      }
      return { ok: true, type: withNullish({ kind: "object", fields }, nullish) };
    }
  }
}

function nullishOf(t: DerivedType): boolean {
  return t.kind !== "typevar" && t.nullish === true;
}

function withNullish(t: DerivedType, nullish: boolean): DerivedType {
  if (t.kind === "typevar") return t;
  if (!nullish) {
    const { nullish: _drop, ...rest } = t;
    return rest;
  }
  return { ...t, nullish: true };
}

/* ══════════════ 类型环境 ══════════════ */

export interface DeclareConflict {
  readonly field: string;
  readonly previous: DerivedType;
  readonly incoming: DerivedType;
  readonly reason: string;
}

/**
 * 类型环境：字段 → 类型，外加一张「类型变量绑定表」。
 *
 * **唯一写入口是 `declare()`。** 所有冲突都在那里报，不会出现
 * 「这张表记 int、那张表记 str」。
 */
export class TypeEnv {
  /**
   * 字段 → 推导期类型。**可能含未绑定类型变量**（如 `array<?1>`）——
   * 那正是 `x = []; x ++ [1]` 能解出来的前提。对外 `get`/`all` 会收窄成
   * 纯 `FieldType`（含未绑定变量的字段通过 `narrowDerived` 返回 null）。
   */
  private readonly fields = new Map<string, DerivedType>();
  /** 类型变量 id → 绑定（未绑定的变量不在表里 = pending）。 */
  private readonly bound = new Map<number, InferredType>();
  /** 迭代期间登记的「生产者」边：字段 ← 表达式，用于跨轮次求解。 */
  private nextVarId = 0;

  /** 本轮是否发生过任何变化（绑定变量 / 新登记字段）。 */
  private changedFlag = false;

  /** 报过的冲突（字段 → 说明），同一字段只报一次。 */
  private readonly conflicts = new Map<string, DeclareConflict>();

  /* ── 类型变量 ── */

  /** 已被复用的类型变量（key → 变量），保证不动点迭代时同一位置拿到同一个。 */
  private readonly varByKey = new Map<string, TypeVar>();

  /**
   * 新建一个类型变量。
   *
   * **不要推进 `changedFlag`** —— 变量只是「待定的槽」，它本身不构成
   * 「类型表发生了变化」。若在这里标脏，每轮迭代都会新建变量 → 永远
   * 判「有变化」→ 不动点不收敛（实测 reply_planned 32 轮仍未收敛）。
   */
  newVar(origin: string): TypeVar {
    return { kind: "typevar", id: this.nextVarId++, origin };
  }

  /**
   * 按**语法位置**复用类型变量。
   *
   * 不动点迭代会把同一段语句反复扫。若每次都给新变量，
   * `x = []` 每轮都产生一个新的 `array<?n>`，类型表永远在变。
   * 用位置做 key 后，同一处 `[]` 在整个推导过程中始终是同一个变量。
   */
  varAt(key: string, origin: string): TypeVar {
    const hit = this.varByKey.get(key);
    if (hit) return hit;
    const v = this.newVar(origin);
    this.varByKey.set(key, v);
    return v;
  }

  /**
   * 解开一个类型变量：沿绑定链走到尽头（union-find 的 `find`）。
   *
   * 为什么必须走到尽头而不是只跳一步：`α := β` 之后 β 才被绑到 int，
   * 只跳一步会返回「未绑定的 β」，调用方据此判「β 未确定」—— 但事实是
   * α 已经确定成 int 了。链式追踪 + **路径压缩**（把 α 直接改指终点）
   * 让后续查找都是 O(1)。
   */
  resolve = (v: TypeVar): InferredType => {
    /* 走到链的尽头，顺便收集路径做压缩 */
    const path: number[] = [];
    let cur: TypeVar = v;
    const seen = new Set<number>();
    for (;;) {
      if (seen.has(cur.id)) break; /* 环（不该出现，防御） */
      seen.add(cur.id);
      const next = this.bound.get(cur.id);
      if (!next) break;
      path.push(cur.id);
      if (!isTypeVar(next)) {
        /* 到头了：把整条路径压到具体类型 */
        for (const id of path) this.bound.set(id, next);
        return next;
      }
      cur = next;
    }
    /* 尽头仍是未绑定变量 —— 把路径压到它（可 O(1) 命中） */
    for (const id of path) this.bound.set(id, cur);
    return cur;
  };

  /**
   * 把一个类型变量绑定到具体类型。
   *
   * 已绑定过就做合一 —— 这保证「同一个变量被两次约束」时也一致。
   */
  bind(v: TypeVar, t: InferredType): { ok: true } | { ok: false; error: UnifyError } {
    const cur = this.bound.get(v.id);

    if (!cur) {
      /*
       * 路径压缩（union-find 式）：**立即**把 t 展开到最终形态再存。
       *
       * 只记 `α := β` 而不展开的话，`resolve(α)` 会返回未绑定的 β，
       * 于是「α 到底是不是 int」要等 β 被绑才知道 —— 那让每次
       * resolve 都退回多步跳转，且链一长就容易漏解。
       *
       * 压缩之后不变式很简单：**bound 里的值要么是具体类型，
       * 要么是尚未绑定的变量**（后者表示「等它」）。
       */
      const resolved = isTypeVar(t) ? this.fullyResolve(t) : this.resolveDeep(t);

      /* `α := α` 无意义 */
      if (isTypeVar(resolved) && resolved.id === v.id) return { ok: true };

      this.bound.set(v.id, resolved);

      /*
       * 绑定到一个「仍未确定」的变量不推进 changed —— 否则
       * `α := β; β := α` 这类互相等待会永远判「有变化」，迭代不收敛。
       * 等 β 真的绑到具体类型时，β 那次 bind 会推进 changed。
       */
      if (!isTypeVar(resolved)) this.changedFlag = true;
      return { ok: true };
    }

    /* 已绑定过：与已有约束合一 */
    const u = unify(cur, t, this.resolve);
    if (!u.ok) return { ok: false, error: u.error };

    /* 合一可能把「变量绑定到变量」进一步解成具体类型 —— 写回并压缩 */
    if (isTypeVar(cur) || isTypeVar(t)) {
      this.bound.set(v.id, u.type);
      if (!isTypeVar(u.type)) this.changedFlag = true;
    }
    return { ok: true };
  }

  /** 反复解开，直到得到具体类型或未绑定的变量。 */
  private fullyResolve(t: InferredType): InferredType {
    let cur: InferredType = t;
    const seen = new Set<number>();
    while (isTypeVar(cur)) {
      if (seen.has(cur.id)) return cur;
      seen.add(cur.id);
      const next = this.bound.get(cur.id);
      if (!next) return cur;
      cur = next;
    }
    /* 结构里可能还嵌着变量（array<α>），一并解开 */
    return this.resolveDeep(cur);
  }

  /** 递归解开结构中的类型变量；遇到未绑定变量就保留它。 */
  private resolveDeep(t: InferredType): InferredType {
    if (isTypeVar(t)) return this.fullyResolve(t);
    if (t.kind === "array") {
      const items = this.resolveDeep(t.items);
      /*
       * 元素仍是未绑定变量时**保留** `array<?n>` —— 外层形状已知。
       * 类型变量本身留在 items 里，等后续使用求解。
       */
      return { ...t, items };
    }
    if (t.kind === "object") {
      /* 字段里未确定的保留成类型变量（与 array 同理） */
      const fields: Record<string, DerivedType> = {};
      for (const [k, v] of Object.entries(t.fields)) fields[k] = this.resolveDeep(v);
      return { ...t, fields };
    }
    return t;
  }

  /**
   * 把一个（可能含变量的）推导结果**落定**成具体类型。
   *
   * ## 顶层变量 vs 结构里的变量
   *
   *   `?1`（顶层变量）      → null：连「是数组还是字符串」都不知道，
   *                          没法进类型表。
   *   `array<?1>`（结构里）  → **保留**：外层形状已知（是数组），
   *                          只是元素类型待定，后续用到了会解出来。
   *
   * 后者必须保留，否则 `x = [];` 之后 `x ++ [1]` 就无从求解 ——
   * 那正是类型变量存在的意义。
   *
   * 推导结束时若仍有未解变量，由调用方（materialize）报
   * 「元素类型无法确定」，而不是在这里静默丢弃。
   */
  finalize(t: InferredType): DerivedType | null {
    const r = this.fullyResolve(t);
    /* 顶层仍是变量 → 连「是数组还是字符串」都不知道，没法登记 */
    if (isTypeVar(r)) return null;
    /* 结构里可能还有未绑定变量（array<?1>）—— 保留，等后续解 */
    return r;
  }

  /* ── 字段登记 ── */

  get(field: string): DerivedType | undefined {
    return this.fields.get(field);
  }

  /**
   * 全部字段的**推导期**类型（可能含未绑定变量，如 `array<?1>`）。
   *
   * 检查过程中必须能看到 `array<?1>`（否则 `b = []; output.tags = b`
   * 就无法把 `?1` 反推成 str）。最终快照请用 `finalizeAll()` 收窄。
   */
  all(): ReadonlyMap<string, DerivedType> {
    return this.fields;
  }

  /** 收窄成纯 `FieldType` 的最终快照（含未绑定变量的字段被剔除）。 */
  finalizeAll(): ReadonlyMap<string, FieldType> {
    const out = new Map<string, FieldType>();
    for (const [k, v] of this.fields) {
      const n = narrowDerived(v);
      if (n) out.set(k, n);
    }
    return out;
  }

  /**
   * 找出类型表里**仍含未绑定变量**的字段。
   *
   * ## 为什么必须有这一步
   *
   * `finalize` 对 `array<?1>` 是「保留」的（外层形状已知，元素待定），
   * 好让 `x = []; x ++ [1]` 能解出来。但如果**推导已经结束** `?1` 还是
   * 没绑定，那 `x` 的类型就不是「唯一确定」的 —— 必须报错。
   *
   * 早先这一步只写在注释里（「由调用方 materialize 报」），**从没实现**，
   * 于是 `x = [];` 单独出现会静默通过，类型是 `array<?1>`。
   *
   * 返回 字段名 → 具体是哪个位置/哪种结构未定（用于错误文案）。
   */
  unresolvedFields(): { field: string; where: string }[] {
    const out: { field: string; where: string }[] = [];
    for (const [field, t] of this.fields) {
      const where = findUnbound(t, "");
      if (where !== null) out.push({ field, where });
    }
    return out;
  }

  /**
   * 登记一个字段的类型。**唯一的写入口。**
   *
   * 已存在时做合一：
   *   合一成功 → 更新（可空性可能被放宽）
   *   合一失败 → 记一条冲突，保留旧值（让后续检查能继续跑）
   */
  declare(field: string, t: InferredType, note?: string): DeclareConflict | null {
    const final = this.finalize(t);
    if (!final) {
      /*
       * 仍含未绑定变量 —— 本轮不登记，等下一轮（可能别的语句会绑定它）。
       * 这不是错误，是不动点迭代的正常中间态。
       */
      return null;
    }

    /*
     * **祖先键已存在时，把值合并进祖先，而不是新开散键。**
     *
     * 契约把 `output` 整棵树 seed 成一个键，于是 `output.text = ...` 这类
     * 赋值若直接 `set("output.text", ...)`，表里就同时存在
     * `output`（整棵树）与 `output.text`（散键）—— 两者各自演进，
     * 查 `output` 时看不到 `text` 的新类型，整块赋值也拿不到期望类型。
     *
     * 所以写入子路径时先找祖先：命中就把子树合并回去，保持
     * 「一棵树只有一个键」这个不变式（`input` 从一开始就是这样）。
     */
    const sep = field.indexOf(".");
    if (sep > 0) {
      const rootKey = field.slice(0, sep);
      const rootType = this.fields.get(rootKey);
      /*
       * **只有根是一棵 object 树时才合并**。
       *
       * 根若是标量（`planning` 曾被单独登记成 str），说明它和这些子路径
       * 根本不是同一个东西 —— 硬合并只会报一串莫名其妙的冲突。
       * 这种情况让子路径**作为独立键**登记（走下面的常规路径）。
       */
      if (rootType && !isTypeVar(rootType) && rootType.kind === "object") {
        const merged = this.mergeAtPath(rootType, field.slice(sep + 1), final);
        if (!merged) {
          if (this.conflicts.has(field)) return null;
          const conflict: DeclareConflict = {
            field,
            previous: rootType,
            incoming: final,
            reason: note ?? "与已存在的整棵树冲突",
          };
          this.conflicts.set(field, conflict);
          return conflict;
        }
        const mergedFinal = this.finalize(merged);
        if (!mergedFinal) return null;
        if (JSON.stringify(rootType) !== JSON.stringify(mergedFinal)) {
          this.fields.set(rootKey, mergedFinal);
          this.changedFlag = true;
        }
        return null;
      }
    }

    const prev = this.fields.get(field);
    if (!prev) {
      this.fields.set(field, final);
      this.changedFlag = true;
      return null;
    }

    /*
     * ## 用 `unify` 而不是 `sameShape`
     *
     * 已登记的类型里可能**含未绑定变量**（`array<?1>`，来自 `x = []`）。
     * `sameShape` 会把 `?1` 与 `int` 判成不同 → 误报冲突，而且结果
     * **依赖语句顺序**：
     *
     *     x = [1,2,3];
     *     x = [];        ← 空数组继承上面的 array<int>  ✅
     *
     *     x = [];        ← array<?1>
     *     x = [1,2,3];   ← 与 ?1 合一 → array<int>       ❌（旧实现报冲突）
     *
     * 不动点迭代的全部意义就是消除顺序依赖，所以这里必须合一：
     * `?1` 会被绑到 `int`，字段类型随之变成 `array<int>`。
     */
    /*
     * 用 `unifyTypes` 而不是裸 `unify` —— 后者是纯函数，**不写回绑定**。
     *
     * 这正是「`b = []; output.tags = b;` 报元素类型未定」的根因：
     * 合一算出 `array<str>`，但 `?0 := str` 没落到 `bound` 里，下一轮
     * 重新解 `b` 仍然是 `array<?0>`，永远解不出来。
     *
     * `unifyTypes` 会递归 `bind`，把结构里的变量真正定下来。
     */
    const u = this.unifyTypes(prev, final);
    if (!u.ok) {
      if (this.conflicts.has(field)) return null;
      const conflict: DeclareConflict = {
        field,
        previous: prev,
        incoming: final,
        reason: note ?? u.error.reason,
      };
      this.conflicts.set(field, conflict);
      return conflict;
    }

    /*
     * 合一成功 —— 把结果写回（可能解出了之前未绑定的变量）。
     *
     * ## 为什么不用 `sameShape` 判断「有没有变」
     *
     * `sameShape` 遇到类型变量返回 **`undefined`**（它的 switch 没有
     * `typevar` 分支），于是 `!sameShape(...)` 恒为 true，每轮都置
     * changed → 不动点永远不收敛（实测：`x = []` 迭代 32 轮报「未收敛」）。
     *
     * 改成比较「合一时是否真的绑定了变量」：`bind` 内部已经在真正绑定
     * 具体类型时置了 changed，这里只需把结果写回，不再自行判断。
     */
    const merged = this.finalize(u.type);
    if (!merged) return null; /* 仍是结构里的未绑定变量，等下一轮 */

    const before = JSON.stringify(prev);
    const after = JSON.stringify(merged);
    if (before !== after) {
      this.fields.set(field, merged);
      this.changedFlag = true;
    }
    return null;
  }

  /**
   * 把 `value` 合并到 `root` 的**子路径**上，返回新的根类型。
   *
   * 路径不存在时补上字段；已存在时**合一一**（而不是覆盖），这样
   * `output.tags = b`（`b` 是 `array<?0>`）与契约已有的 `array<str>`
   * 相遇时能把 `?0` 绑定成 `str`。
   *
   * 放在类里而不是独立函数，是因为合一需要写回变量绑定（`unifyTypes`）。
   */
  private mergeAtPath(
    root: InferredType,
    path: string,
    value: InferredType,
  ): InferredType | null {
    if (!path) {
      const u = this.unifyTypes(root, value);
      return u.ok ? u.type : null;
    }

    const [head, ...rest] = path.split(".");
    const tail = rest.join(".");

    if (!isTypeVar(root) && root.kind === "object") {
      const cur = root.fields[head!];
      const next =
        cur === undefined
          ? rest.length === 0
            ? value
            : this.buildPath(rest, value)
          : this.mergeAtPath(cur, tail, value);
      if (!next) return null;
      return { ...root, fields: { ...root.fields, [head!]: next } };
    }

    /* 走到了标量上还有个 `.xxx` —— 非法子路径 */
    return null;
  }

  /** 从一串路径段构造嵌套 object。 */
  private buildPath(segs: readonly string[], value: InferredType): InferredType {
    if (segs.length === 0) return value;
    const [head, ...rest] = segs;
    return { kind: "object", fields: { [head!]: this.buildPath(rest, value) } };
  }

  /** 直接写入（用于契约 / 函数注册表这类**权威来源**，它们不该冲突）。 */
  seed(field: string, t: FieldType): void {
    if (this.fields.has(field)) return;
    this.fields.set(field, t);
    this.changedFlag = true;
  }

  takeConflicts(): DeclareConflict[] {
    return [...this.conflicts.values()];
  }

  /* ── 迭代控制 ── */

  /** 取走并重置「本轮是否变化」标志。 */
  takeChanged(): boolean {
    const c = this.changedFlag;
    this.changedFlag = false;
    return c;
  }

  /**
   * 跑不动点迭代。
   *
   * `pass` 是「扫一遍全部语句 / 节点」的函数。它会反复执行，
   * 直到「没有新字段、没有新绑定、没有宽松化」为止。
   *
   * 上限 `maxRounds` 只是保险 —— 正常情况下类型变量有限，必然收敛。
   */
  fixpoint(pass: () => void, maxRounds = 32): { rounds: number; converged: boolean } {
    for (let i = 1; i <= maxRounds; i++) {
      this.takeChanged();
      pass();
      if (!this.takeChanged()) return { rounds: i, converged: true };
    }
    return { rounds: maxRounds, converged: false };
  }

  /* ── 表达式级别的合一 ── */

  /**
   * 合一两个类型；失败时返回错误说明。
   *
   * 与直接调 `unify()` 的区别：这里会**写回**变量绑定（`bind`），
   * 所以 `array<?1>` 与 `array<int>` 合一之后，`?1` 真的变成 int，
   * 后续再查 `x` 的元素类型就是 int 了。
   */
  unifyTypes(
    a: InferredType,
    b: InferredType,
  ): { ok: true; type: InferredType } | { ok: false; error: UnifyError } {
    /* 先把两边都解到「变量或结构」的形态 */
    const u = unify(a, b, this.resolve);
    if (!u.ok) return u;

    /* 写回：a 是变量就绑它，b 是变量就绑 b */
    if (isTypeVar(a)) {
      const r = this.bind(a, b);
      if (!r.ok) return { ok: false, error: r.error };
    } else if (isTypeVar(b)) {
      const r = this.bind(b, a);
      if (!r.ok) return { ok: false, error: r.error };
    } else if (a.kind === "array" && b.kind === "array") {
      /* 元素类型里可能还有变量 —— 递归下去把它们绑掉 */
      const inner = this.unifyTypes(a.items, b.items);
      if (!inner.ok) return inner;
    } else if (a.kind === "object" && b.kind === "object") {
      for (const k of Object.keys(a.fields)) {
        const bf = b.fields[k];
        if (!bf) continue;
        const inner = this.unifyTypes(a.fields[k]!, bf);
        if (!inner.ok) return inner;
      }
    }
    return { ok: true, type: u.type };
  }

  /** 解析一个（可能带点路径 / 下标）的字段路径。 */
  typeAt(field: string): FieldType | null {
    const direct = this.fields.get(field);
    if (direct) return narrowDerived(direct);
    const ref = resolveFieldRef(field, (k) => this.fields.has(k));
    const root = this.fields.get(ref.key);
    if (!root) return null;
    /* 下钻失败（路径不存在）→ null，**不能回退到根类型**（那会把 x.nope 当成 x） */
    const drilled = derivedAtPath(root, ref.rest.join("."));
    return drilled ? narrowDerived(drilled) : null;
  }
}

/**
 * 在类型结构里递归找「未绑定的类型变量」。
 *
 * 返回 null = 全部已确定；否则返回人话描述（如「元素类型」）。
 */
function findUnbound(t: unknown, path: string): string | null {
  if (!t || typeof t !== "object") return null;

  /* 类型变量的内部形态：{ kind: "var", id } 或类似 —— 由 isTypeVar 判定 */
  if (isTypeVar(t as InferredType)) {
    return path === "" ? "类型" : path;
  }

  const node = t as { kind?: string; items?: unknown; fields?: Record<string, unknown> };
  if (node.kind === "array") {
    return findUnbound(node.items, path === "" ? "元素类型" : `${path} 的元素类型`);
  }
  if (node.kind === "object") {
    const fields = node.fields ?? {};

    /*
     * **空对象是不可确定的类型。**
     *
     * 语言没有动态字典 —— `x = {}` 之后 `x.anything` 会报错，所以
     * 「零字段的对象」几乎从不等于作者的意图。它一定是漏了字段，
     * 或者想写 `null`。
     *
     * 注意这与 `x = {}` 然后另一分支 `x = {a:1}` 不同：那种情况会被
     * `unify` 判成字段集不同 → 冲突（也是对的，纯静态不允许扩展）。
     */
    if (Object.keys(fields).length === 0) {
      return path === "" ? "字段集为空（不允许动态字典）" : `${path} 的字段集为空`;
    }

    for (const [k, v] of Object.entries(fields)) {
      const r = findUnbound(v, path === "" ? `字段 ${k}` : `${path} 的字段 ${k}`);
      if (r !== null) return r;
    }
  }
  return null;
}
