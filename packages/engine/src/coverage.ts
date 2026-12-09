/**
 * 发布期的覆盖证明（z3 / SMT）。
 *
 * 证明「∀ 输入取值，`requiredOutputs` 里的字段都能被产出」。
 * 手写穷举做不到跨字段联合条件（`score>80 AND att>50`），
 * 也证明不了嵌套路径 —— 那些交给 SMT。
 *
 * 只在 publish 时跑（首次约 650ms，之后 6~40ms），运行期零代价。
 * z3 是 WASM，加载与求解都可能抛，用 `fromPromise` 兜住。
 */

import { ResultAsync, fromPromise } from "neverthrow";

import type { Cond, Literal } from "@silvermelon233/cflows-schema";
import { OPS, operandOf, otherFieldOf, leftLiteralOf, leftFieldOf } from "@silvermelon233/cflows-schema";
import { fieldsIn, literalsIn } from "@silvermelon233/cflows-schema";
import type { FieldType } from "@silvermelon233/cflows-schema";
import { toField, type SchemaRef } from "./compile.js";
import { resolveFieldRef, typeAtPath as typeAtPathTolerant } from "@silvermelon233/cflows-schema";

export interface CoverageQuery {
  readonly table: Readonly<Record<string, FieldType | import("zod").ZodType>>;
  readonly field: string;
  readonly producers: ReadonlyArray<{
    readonly id: string;
    readonly when?: Cond;
    readonly requires: ReadonlyArray<string>;
  }>;
  readonly producersOf: ReadonlyMap<string, readonly {
    readonly id: string;
    readonly when?: Cond;
    readonly requires: ReadonlyArray<string>;
  }[]>;
  readonly seeds: ReadonlySet<string>;
}

export interface CoverageResult {
  readonly proved: boolean;
  readonly counterexample?: string;
  readonly ms: number;
  /**
   * 无法编码成 SMT 的条件（`字段.算子`）。
   *
   * 这些条件按「安全近似」参与证明：方向取决于证明用途（见 `EncodeMode`）。
   * 保留下来是为了在失败时告诉用户「为什么不精确」，而不是让人对着
   * 一个莫名其妙的反例猜。
   */
  readonly unencodable?: readonly string[];
}

/**
 * 无法编码时取哪个方向的近似。
 *
 * 条件 `c` 编不出来时，用一个近似 `w` 代替。要保证结论仍然可靠，
 * `w` 与 `c` 的大小关系必须和证明的形状匹配：
 *
 *   under（w ⊆ c）：`w` 更小。证明「`w` 恒真」比「`c` 恒真」**更难**，
 *                  所以证出来了就一定成立 —— 可达性、覆盖完整性用它。
 *
 *   over （w ⊇ c）：`w` 更大。证明「`w` 之间互不相交」比「`c` 之间」**更难**，
 *                  证出来了也一定成立 —— 互斥用它。
 *
 * 反过来说：覆盖证明用 over 会**假通过**（漏报，危险），
 * 互斥证明用 under 会**假互斥**（运行期冲突）。两者都不能混。
 */
/**
 * z3 的 solver term（`Bool` / `Int` / `Expr`…）。
 *
 * z3-solver 没有提供可用的公开类型，这些值只能作为**不透明外部值**在
 * 本模块内传递/组合（交给 z3 的 `Or`/`And`/`Solver.add` 等）。用 `unknown`
 * 而非 `any`：既表达「不透明」，又禁止对它做任意隐式操作（要操作必须显式
 * 交给 z3 的 API，那些接受 `unknown`）。
 */
type Z3Term = {
  readonly eq: (o: Z3Term | number | boolean | string) => Z3Term;
  readonly ne: (o: Z3Term | number | boolean | string) => Z3Term;
  readonly gt: (o: Z3Term | number) => Z3Term;
  readonly ge: (o: Z3Term | number) => Z3Term;
  readonly lt: (o: Z3Term | number) => Z3Term;
  readonly le: (o: Z3Term | number) => Z3Term;
};

/**
 * z3 term 工厂（`Z3Api` 返回的 term）。
 *
 * `Z3.const/val/Or/And/Not/Distinct` 等返回的是上面那个不透明 `Z3Term`。
 * 之所以保留 `any`（此处无法用更窄类型）：
 *   - 这些是 z3-solver 的 WASM 值，库没给可用导出类型；
 *   - 但我们**只**通过 `Z3Term` 的 6 个比较方法操作它们，其余交给
 *     `Z3Api`，所以对 term 本身而言是完全类型安全的。
 */

type EncodeMode = "under" | "over";

type Z3Api = {
  Solver: new () => {
    add: (...a: unknown[]) => void;
    check: () => Promise<"sat" | "unsat" | "unknown">;
    model: () => Promise<{ eval: (e: unknown, complete?: boolean) => { toString(): string } }>;
    set: (k: string, v: unknown) => void;
  };
  Int: { const: (name: string) => Z3Term; val: (n: number, sort?: unknown) => Z3Term };
  Real: { const: (name: string) => Z3Term; val: (n: number, sort?: unknown) => Z3Term };
  Bool: { const: (name: string) => Z3Term; val: (b: boolean) => Z3Term };
  Or: (...a: unknown[]) => Z3Term;
  And: (...a: unknown[]) => Z3Term;
  Not: (a: unknown) => Z3Term;
  Distinct: (...a: unknown[]) => Z3Term;
};

/**
 * z3 加载失败（环境问题，不是 flow 的问题）。
 *
 * `z3-solver` 是**必需依赖** —— 它承担正确性证明（分支互斥 / 穷尽 /
 * 响应可达）。没有它就无法回答「这份 flow 会不会同时走两个分支」
 * 「有没有哪个输入谁都不产出」。
 */
export class Z3UnavailableError extends Error {
  constructor(cause: unknown) {
    super(
      "无法加载 z3-solver —— 它是 cflows 的必需依赖（覆盖/互斥证明用它）。\n" +
        `  原因：${cause instanceof Error ? cause.message : String(cause)}\n` +
        "  → 检查 node_modules 是否完整（npm install），或平台的 WASM 是否被禁用。",
    );
    this.name = "Z3UnavailableError";
  }
}

/**
 * **eager 初始化**：模块加载时就开始准备 z3 上下文。
 *
 * ## 为什么不像原来那样懒加载
 *
 * 懒加载的问题是**失败时机错**：错误会拖到第一次发布校验时才炸，
 * 而那时调用方已经在处理「发布流程」，报错会被误读成「flow 有问题」。
 * 更糟的是首次调用要额外等几百毫秒（WASM 初始化），让发布延迟看起来
 * 像是求解慢。
 */

/**
 * z3 的加载结果 —— **`ResultAsync`，不是裸 Promise**。
 *
 * eager 的取舍：
 *   - 模块加载即开始初始化 —— 环境坏会在导入那一刻暴露
 *   - 初始化是异步的，但**失败用 `Err(Z3UnavailableError)` 表达**，
 *     与「证明失败」彻底分开
 *   - 因为 z3 是必需依赖，提前付出这个代价是应该的
 *
 * ## 为什么不用裸 Promise
 *
 * Promise 的失败通道是 rejection —— 那是「异常」，需要 try/catch 或
 * `.catch` 才能拿到。`ResultAsync` 把失败变成**返回值**，调用方
 * `.andThen` 链式处理，不需要任何异常机制。
 */
const z3Ready: ResultAsync<Z3Api, Z3UnavailableError> = ResultAsync.fromPromise(
  (async () => {
    const mod = await import("z3-solver");
    const { Context } = await mod.init();
    const Z3 = Context("main");
    return {
      Solver: Z3.Solver,
      Int: Z3.Int,
      Real: Z3.Real,
      Bool: Z3.Bool,
      Or: Z3.Or,
      And: Z3.And,
      Not: Z3.Not,
      Distinct: Z3.Distinct,
    } as unknown as Z3Api;
  })(),
  (e) => new Z3UnavailableError(e),
);

function getZ3(): ResultAsync<Z3Api, Z3UnavailableError> {
  return z3Ready;
}

interface Codec {
  readonly field: string;
  readonly kind: "enum" | "int" | "real" | "bool" | "set";
  readonly members?: ReadonlyMap<string, unknown>;
  readonly lits?: ReadonlyMap<string, number>;
  readonly otherIdx?: number;
  readonly nullIdx?: number;
  readonly term: Z3Term | undefined;
  /**
   * 「容器为空」的自由布尔（仅 `set` codec 有）。
   *
   * 与 `members` 配合建立约束：有成员在 → 非空。
   * 见 `memberOf` 里往 `domain` 追加的那条。
   */
  readonly empty?: Z3Term | undefined;
  /**
   * 「字段 == null」的自由布尔（仅**可空**的非 enum 标量有）。
   *
   * 对可空 int/float/bool，z3 的 term 只建模了「有值」的情形；null 单独用一个
   * 布尔表示。所有非 null 的比较都包 `¬isNull`（null 时比较恒假，与运行期
   * 一致）；`x == null` → isNull；`x != null` → ¬isNull。
   *
   * enum 的 null 走 `nullIdx`（值域里多一个槽），不用这个。
   */
  readonly isNull?: Z3Term | undefined;
  readonly domain: Z3Term[];
}

export function verifyCoverage(
  q: CoverageQuery,
): ResultAsync<CoverageResult, Z3UnavailableError> {
  const t0 = Date.now();

  return getZ3().andThen((Z3) =>
    fromPromise(
      (async () => {
      const ctx = new CodecFactory(Z3, q.table);

      const allConds = collectConds(q);
      for (const c of allConds) ctx.registerLiterals(c);

      /*
       * 可达性证明要成立的是「字段一定能产出」= `reachable` 恒真。
       * 编不出来的条件取 under（false），使 `reachable` 更小 ——
       * 证出来了才一定成立，不会假通过。
       */
      const unencodable = new Set<string>();

      const solver = new Z3.Solver();
      solver.set("timeout", 5000);

      const memo = new Map<string, Z3Term>();
      const reachable = (field: string, depth: number): Z3Term => {
        const hit = memo.get(field);
        if (hit) return hit;
        if (depth > 20) {
          return Z3.Bool.val(true);
        }

        if (q.seeds.has(field)) {
          const t = Z3.Bool.val(true);
          memo.set(field, t);
          return t;
        }

        /*
         * 字段名可能是**完整路径**（`feedback.context.query`），而生产者
         * 的键是它声明的根字段（`feedback.context`）。两者不是同一个字符串，
         * 不能直接查 `producersOf` —— 必须按最长前缀对齐。
         *
         * 这与运行期 `dispatch` 的 `resolveWire` 是同一套规则（field-path.ts）。
         * 漏掉它会让可达性证明判「这个字段没人产出」，
         * 于是响应字段整条链被判不可达 —— 实测 feedback / reply 两个场景
         * 都因此发布被拒。
         */
        const root = rootOf(field, (k) => q.producersOf.has(k));
        const ps = q.producersOf.get(root) ?? [];
        if (ps.length === 0) {
          const t = Z3.Bool.val(false);
          memo.set(field, t);
          return t;
        }

        const branches = ps.map((p) => {
          const condTerm = p.when
            ? encodeCond(p.when, ctx, Z3, "under", unencodable)
            : Z3.Bool.val(true);
          const inputTerms = p.requires.map((f) => reachable(f, depth + 1));
          return inputTerms.length > 0 ? Z3.And(condTerm, ...inputTerms) : condTerm;
        });

        const t = branches.length === 1 ? (branches[0] ?? Z3.Bool.val(false)) : Z3.Or(...branches);
        memo.set(field, t);
        return t;
      };

      solver.add(Z3.Not(reachable(q.field, 0)));
      for (const codec of ctx.codecs.values()) {
        for (const d of codec.domain) solver.add(d);
      }

      const r = await solver.check();
      const ms = Date.now() - t0;

      if (r === "unsat") {
        return { proved: true, ms, ...noteList(unencodable) };
      }
      if (r === "unknown") {
        return {
          proved: false,
          ms,
          counterexample: "求解超时或无法判定（可能存在跨字段约束超出 z3 处理能力）",
          ...noteList(unencodable),
        };
      }

      const m = await solver.model();
      const parts: string[] = [];
      for (const codec of ctx.codecs.values()) {
        if (codec.kind === "set") {
          const present: string[] = [];
          for (const [key, b] of codec.members ?? new Map()) {
            if (String(m.eval(b, true)) === "true") present.push(key);
          }
          parts.push(`${codec.field} ⊇ {${present.join(", ")}}`);
          continue;
        }
        const v = m.eval(codec.term, true);
        const decoded = ctx.decode(codec, v);
        if (decoded !== undefined) parts.push(`${codec.field} = ${JSON.stringify(decoded)}`);
      }

      return {
        proved: false,
        ms,
        counterexample: parts.length > 0 ? parts.join(", ") : "（无法给出具体反例）",
        ...noteList(unencodable),
      };
      })(),
      (e) => e as Z3UnavailableError,
    ),
  );
}

function collectConds(q: CoverageQuery): Cond[] {
  const out: Cond[] = [];
  const seen = new Set<string>();

  const walk = (field: string): void => {
    if (seen.has(field)) return;
    seen.add(field);
    for (const p of q.producersOf.get(field) ?? []) {
      if (p.when) out.push(p.when);
      for (const f of p.requires) walk(f);
    }
  };
  walk(q.field);
  return out;
}

class CodecFactory {
  readonly codecs = new Map<string, Codec>();
  private readonly literalSeen = new Map<string, Set<string>>();

  private readonly table: Record<string, FieldType>;

  constructor(
    private readonly Z3: Z3Api,
    table: Readonly<Record<string, FieldType | import("zod").ZodType>>,
  ) {
    /* 入口归一化：调用方可能传 zod（测试 / 旧代码），内部只用 FieldType */
    this.table = Object.fromEntries(
      Object.entries(table).flatMap(([k, v]) => {
        const t = toField(v);
        return t ? [[k, t] as const] : [];
      }),
    );
  }

  /** 某字段在条件里出现过的字面量（字符串形式）。 */
  literalValuesOf(field: string): string[] {
    return [...(this.literalSeen.get(field) ?? new Set<string>())];
  }

  registerLiterals(c: Cond): void {
    for (const f of fieldsIn(c)) {
      let set = this.literalSeen.get(f);
      if (!set) {
        set = new Set();
        this.literalSeen.set(f, set);
      }
      for (const lit of literalsIn(c)) set.add(String(lit));
    }
  }

  /** 按路径查字段类型（支持 `input.score` 这种子路径）。 */
  private resolveFieldType(field: string): FieldType | undefined {
    const direct = this.table[field];
    if (direct !== undefined) {
      const t = toField(direct);
      if (t) return t;
    }
    /* 最长前缀 + 下钻 */
    const ref = resolveFieldRef(field, (k) => this.table[k] !== undefined);
    const root = this.table[ref.key];
    if (root === undefined) return undefined;
    const rootType = toField(root);
    if (!rootType) return undefined;
    if (ref.rest.length === 0) return rootType;
    return typeAtPathTolerant(rootType, ref.rest.join(".")) ?? undefined;
  }

  get(field: string): Codec {
    const hit = this.codecs.get(field);
    if (hit) return hit;

    /*
     * 字段类型查找**必须支持子路径**：字段表里只有生产者声明的根字段
     * （`input`），而条件里写的是 `input.score`。
     *
     * 直接用 `this.table[field]` 精确查会 miss，于是退化成「字符串 enum」
     * 编码 —— 排序比较就变成字符串比较，z3 会给出 `score = "60"` 这种
     * 荒谬反例，把正确的互斥判定成冲突（实测踩过）。
     */
    const ft = this.resolveFieldType(field);

    let codec: Codec;

    if (ft?.kind === "array") {
      /*
       * array 建成 `set` codec：一组「成员是否在容器里」的自由布尔。
       *
       * 这个建模是**精确**的（幂集 ↔ 独立布尔）。
       * 元素的类型约束由编译期保证（`elementOf "非法值"` 会被拒），
       * 不需要 z3 建模。
       */
      const members = new Map<string, unknown>();
      /*
       * `isEmpty` 需要一个**自由布尔** —— set codec 里没有「长度」，
       * 无法从成员推出是否为空（成员集只含条件里出现过的值）。
       * 约束由 `memberOf` 在成员创建时追加：有了成员就一定非空。
       */
      const empty = this.Z3.Bool.const(`empty_${sanitize(field)}`);
      codec = { field, kind: "set", members, empty, term: undefined, domain: [] };
      this.codecs.set(field, codec);
      return codec;
    }

    if (ft?.kind === "bool") {
      const term = this.Z3.Bool.const(sanitize(field));
      codec = { field, kind: "bool", term, domain: [], ...(ft.nullish === true ? { isNull: this.Z3.Bool.const(`isnull_${sanitize(field)}`) } : {}) };
    } else if (ft?.kind === "int") {
      const term = this.Z3.Int.const(sanitize(field));
      codec = { field, kind: "int", term, domain: [], ...(ft.nullish === true ? { isNull: this.Z3.Bool.const(`isnull_${sanitize(field)}`) } : {}) };
    } else if (ft?.kind === "float") {
      /*
       * float 必须用 **Real**，不能用 Int。
       *
       * 旧实现把 float 建成 Int —— `a > 1.5` 实际证明的是 `a > floor(1.5)`
       * 即 `a > 1`，而运行期是精确的 `a > 1.5`。两边不一致：`a = 1.2`
       * 时 z3 认为成立、运行期不成立。那会让互斥/覆盖证明的结论失真。
       */
      const term = this.Z3.Real.const(sanitize(field));
      codec = { field, kind: "real", term, domain: [], ...(ft.nullish === true ? { isNull: this.Z3.Bool.const(`isnull_${sanitize(field)}`) } : {}) };
    } else {
      const term = this.Z3.Int.const(sanitize(field));

      const declared = ft?.kind === "enum" ? ft.values : undefined;
      if (declared && declared.length > 0) {
        const map = new Map<string, number>();
        declared.forEach((v, i) => map.set(v, i));

        const nullish = ft?.nullish === true;
        const nullIdx = nullish ? declared.length : undefined;
        const upper = nullish ? declared.length : declared.length - 1;

        codec = {
          field,
          kind: "enum",
          lits: map,
          ...(nullIdx !== undefined ? { nullIdx } : {}),
          term,
          domain: [this.Z3.And(term.ge(0), term.le(upper))],
        };
        this.codecs.set(field, codec);
        return codec;
      }

      const lits = [...(this.literalSeen.get(field) ?? new Set<string>())].filter(
        (l) => l !== "null",
      );
      const map = new Map<string, number>();
      lits.forEach((l, i) => map.set(l, i));

      const nullish = ft?.nullish === true;
      const otherIdx = lits.length;
      const nullIdx = nullish ? lits.length + 1 : undefined;
      const upper = nullish ? lits.length + 1 : otherIdx;

      codec = {
        field,
        kind: "enum",
        lits: map,
        otherIdx,
        ...(nullIdx !== undefined ? { nullIdx } : {}),
        term,
        domain: [this.Z3.And(term.ge(0), term.le(upper))],
      };
    }

    this.codecs.set(field, codec);
    return codec;
  }

  decode(codec: Codec, v: unknown): unknown {
    const s = String(v);
    if (codec.kind === "bool") return s === "true";
    if (codec.kind === "int" || codec.kind === "real") {
      const n = Number(s);
      return Number.isFinite(n) ? n : s;
    }
    const idx = Number(s);
    if (!Number.isFinite(idx)) return s;

    /* null 槽位 */
    if (codec.nullIdx !== undefined && idx === codec.nullIdx) return null;

    for (const [lit, i] of codec.lits ?? []) {
      if (i === idx) return lit;
    }
    /*
     * otherIdx 表示「不在条件里出现过的取值」——反例里显示它比显示
     * 「（其他取值）」更有用，直接给出这个占位说明。
     */
    if (codec.otherIdx !== undefined && idx === codec.otherIdx) return "（其他取值）";
    return "（超出域）";
  }
}

function encodeCond(
  c: Cond,
  ctx: CodecFactory,
  Z3: Z3Api,
  mode: EncodeMode = "under",
  unencodable?: Set<string>,
): Z3Term {
  if ("all" in c) {
    return Z3.And(...c.all.map((x) => encodeCond(x, ctx, Z3, mode, unencodable)));
  }
  if ("any" in c) {
    return Z3.Or(...c.any.map((x) => encodeCond(x, ctx, Z3, mode, unencodable)));
  }

  /*
   * 取反时近似方向**翻转**：
   *
   *   w ⊆ c  ⇒  ¬w ⊇ ¬c
   *
   * 所以 `under` 进 `not` 要变 `over`，否则整个近似的方向就错了。
   */
  if ("not" in c) {
    const inner: EncodeMode = mode === "under" ? "over" : "under";
    return Z3.Not(encodeCond(c.not, ctx, Z3, inner, unencodable));
  }

  /*
   * 左操作数是**字面量**（`"a" elementOf tags`）。
   *
   * 语义上是「用这个常量去查」，没有字段可编码 —— 所以直接把它当成
   * 一个已确定的值参与：
   *
   *   elementOf  + 右值是容器 → 容器的这个成员是否为真
   *   其他算子   + 字面量左操作数 → 恒真/恒假（常量比较，编译期已判）
   *
   * 常量比较由编译器在别处处理；能走到这里的只有 elementOf。
   */
  const leftLit = leftLiteralOf(c);
  if (leftLit !== undefined) {
    const other = otherFieldOf(c);
    if (c.op === "elementOf" && other !== null) {
      const container = ctx.get(other);
      if (container.kind !== "set") return Z3.Bool.val(false);
      return memberOf(container, String(leftLit), Z3);
    }
    /* 其他情况：常量 vs 常量，无法用 codec 表达 → 按方向取近似 */
    noteUnencodable(unencodable, c);
    return Z3.Bool.val(mode === "over");
  }

  /*
   * 右值是**另一个字段**（`a > b`）。
   *
   * 只有数值类型能到这里（编译期已拦截 str/enum），所以两边的 term 都是
   * 值本身（`Int` 常量），直接做算术比较是精确的。
   */
  const otherField = otherFieldOf(c);
  if (otherField !== null) {
    /*
     * `x in container` —— 两侧都是变量，右侧是容器。
     *
     * 容器在 z3 里是 `set` codec（一组自由布尔成员），所以「x 是成员」
     * 不能编成「两个 term 相等」。正确做法是把 x 的具体取值当作成员名：
     *
     *   container ⊆ {a, b, c}（条件里出现过的成员）
     *   x ∈ container  →  Or(container.contains(a) ∧ x==a, ...)
     *
     * 对 map 则看键。两者在运行期都是「容器里有这个值」。
     */
    /*
     * `x in container`：两侧都是变量。
     *
     * ## 编码方式
     *
     * 容器是 `set` codec（自由布尔成员）。「x 是成员」要展开成：
     *
     *     Or( x==v₁ ∧ v₁∈container,  x==v₂ ∧ v₂∈container, ... )
     *
     * vᵢ 取自 **x 所在类型的所有可能取值**（enum 的枚举值 / str 出现过的
     * 字面量）。不能只取容器里已登记的成员 —— 那样当容器还没被任何
     * elementOf 条件引到时成员集为空，会退化成「恒假」，与运行期分叉
     * （实测误放：`k elementOf tags` 被认为与 `k == "a"` 互斥）。
     */
    if (c.op === "elementOf") {
      const left = ctx.get(fieldOf(c));
      const right = ctx.get(otherField);
      if (right.kind !== "set" || left.kind === "set") {
        noteUnencodable(unencodable, c);
        return Z3.Bool.val(mode === "over");
      }
      return membershipTerm(right, left, ctx, Z3);
    }

    const left = ctx.get(fieldOf(c));
    const right = ctx.get(otherField);
    const l = left.term;
    const r = right.term;
    if (l === undefined || r === undefined) {
      noteUnencodable(unencodable, c);
      return Z3.Bool.val(mode === "over");
    }

    switch (c.op) {
      case "gt":
        return l.gt(r);
      case "gte":
        return l.ge(r);
      case "lt":
        return l.lt(r);
      case "lte":
        return l.le(r);
      case "eq":
        return l.eq(r);
      case "ne":
        return Z3.Not(l.eq(r));
      default:
        /* 其余算子不支持字段右值（编译期已拒） */
        noteUnencodable(unencodable, c);
        return Z3.Bool.val(mode === "over");
    }
  }

  const codec = ctx.get(fieldOf(c));
  const def = OPS[c.op];

  const term = def.encode(
    { term: codec.term, operand: operandOf(c) },
    {
      literal: (t: unknown, v: Literal) => encodeEq(codec, v, Z3) ?? null,
      isNumeric: codec.kind === "int" || codec.kind === "real",
      isInteger: codec.kind === "int",
      empty: codec.kind === "set" ? () => codec.empty : undefined,
      member:
        codec.kind === "set"
          ? (v: Literal) => {
              const key = String(v);
              const map = codec.members as Map<string, unknown>;
              let b = map.get(key);
              if (b === undefined) {
                b = Z3.Bool.const(`mem_${sanitize(codec.field)}_${sanitize(key)}`);
                map.set(key, b);
              }
              return b;
            }
          : undefined,
    },
    Z3,
  );

  if (term === null) {
    /*
     * 算子明确声明「无法编码」。
     *
     * **不能一律当 false**：`false` 是 under 近似，用在互斥证明里会让
     * 「两个都不可能成立」被误判为互斥（等于放行一个运行期必冲突的配置）。
     * 按调用方声明的方向取近似，并记下来。
     */
    noteUnencodable(unencodable, c);
    return Z3.Bool.val(mode === "over");
  }
  let result = term as Z3Term;

  /*
   * **可空标量的 null 守卫**（bool/int/float 的 isNull）：
   *
   * - `x == null`  → isNull；`x != null` → ¬isNull（encodeEq 已处理，
   *   这里 `isNullEq` 标记用来**跳过**下面的包裹）
   * - 其它所有比较（eq/ne/gt/...）在 x 为 null 时运行期恒假 ——
   *   所以包成 `And(¬isNull, 真实比较)`，把 null 情形排除掉。
   * - `nonNull:true`（`x!`）本义就是 ¬isNull，语义已被上面覆盖；
   *   额外再 And 一次 ¬isNull 也无害。
   *
   * enum 的 null 走 nullIdx，不用 isNull，不在此处。
   */
  if (codec.isNull !== undefined) {
    const isNullEq =
      (c.op === "eq" || c.op === "ne") &&
      "value" in c &&
      (c as { value?: unknown }).value === null;
    if (!isNullEq) {
      result = Z3.And(Z3.Not(codec.isNull), result);
    }
  }

  return result;
}

/**
 * 记下「这个条件编不出来」。
 *
 * 只在失败报告里展示 —— 证明通过时没必要打扰用户。
 */
/** 把「不可编码」集合塞进结果对象（空集就不带这个键）。 */
function noteList(seen: Set<string>): { unencodable?: readonly string[] } {
  return seen.size > 0 ? { unencodable: [...seen] } : {};
}

function noteUnencodable(seen: Set<string> | undefined, c: Cond): void {
  if (!seen) return;
  const f = leftFieldOf(c);
  const op = "op" in c ? c.op : "（复合条件）";
  seen.add(f ? `${f} ${op}` : op);
}

/**
 * 「elem 是 container 的成员」的 z3 编码。
 *
 * 枚举 **elem 类型的全部可能取值**，逐个展开：
 *
 *     Or( elem==v ∧ v∈container, ... )
 *
 * 为什么枚举 elem 而不是 container 的已登记成员：容器的成员集是按需增长的
 * （只有被 contains 字面量引用过才登记）。若容器尚未被引用，成员集为空，
 * 只枚举成员就会退化成恒假 —— 与运行期分叉，产生**误放**。
 *
 * 枚举 elem 侧的取值是完备的：elem 的值必然落在它自己的类型域里
 * （enum 的枚举值、str 的出现字面量 + other 槽）。
 */
function membershipTerm(
  container: Codec,
  elem: Codec,
  ctx: CodecFactory,
  Z3: Z3Api,
): Z3Term {
  const candidates = candidateStrings(elem, ctx);
  if (candidates.length === 0) return Z3.Bool.val(false);

  const member = (name: string): Z3Term => memberOf(container, name, Z3);

  return Z3.Or(
    ...candidates.map((name) => Z3.And(member(name), encodeEq(elem, name, Z3) ?? Z3.Bool.val(false))),
  );
}

/**
 * 取叶子的字段名。
 *
 * 调用前必须已经排除了「字面量左操作数」的形态（见 encodeCond 开头的分支），
 * 所以这里断言非空。
 */
function fieldOf(c: Cond): string {
  return leftFieldOf(c) ?? "";
}

/** 取「name 是 container 的成员」这个布尔量（不存在则创建）。 */
function memberOf(container: Codec, name: string, Z3: Z3Api): Z3Term {
  const map = container.members as Map<string, Z3Term>;
  let b = map.get(name);
  if (b === undefined) {
    b = Z3.Bool.const(`mem_${sanitize(container.field)}_${sanitize(name)}`);
    map.set(name, b);

    /*
     * 「这个成员在容器里」→「容器非空」：
     *
     *     ¬empty ∨ ¬member        （等价于 member → ¬empty）
     *
     * 追加到 codec.domain，求解前统一 add 进 solver（见 228/874/972 行）。
     *
     * 方向是**可靠**的：它只禁止「既空又有成员」这种自相矛盾的状态，
     * 不声称「没有成员就是空」—— 成员集只枚举条件里出现过的值，
     * 真实容器可能还有别的元素。
     */
    if (container.empty !== undefined) {
      container.domain.push(Z3.Or(Z3.Not(container.empty), Z3.Not(b)));
    }
  }
  return b;
}

/**
 * 一个标量 codec 的所有可能取值（字符串形式）。
 *
 *   enum  → 枚举值
 *   str   → 条件里出现过的字面量；**不含 other 槽**（那代表无穷多其他值，
 *           无法逐一举证，只能保守忽略 —— 方向是误拒，安全）
 */
function candidateStrings(elem: Codec, ctx: CodecFactory): string[] {
  if (elem.lits && elem.lits.size > 0) return [...elem.lits.keys()];
  const seen = ctx.literalValuesOf(elem.field);
  return seen.filter((v) => v !== "null");
}

function encodeEq(codec: Codec, v: Literal, Z3: Z3Api): Z3Term | undefined {
  /* set codec 没有 term（成员是各自的布尔）—— 不该走 eq 编码 */
  const term = codec.term;
  if (term === undefined) return undefined;
  if (v === null) {
    /* enum 用值域里的 null 槽；其它可空标量用独立 isNull 布尔 */
    if (codec.isNull !== undefined) return codec.isNull;
    return codec.nullIdx !== undefined ? term.eq(codec.nullIdx) : Z3.Bool.val(false);
  }

  if (codec.kind === "bool") {
    return typeof v === "boolean" ? term.eq(Z3.Bool.val(v)) : undefined;
  }
  if (codec.kind === "int") {
    const n = typeof v === "number" ? v : Number(v);
    /* int 字段只能等于整数 —— 4.2 不等于任何合法值 */
    return Number.isFinite(n) ? term.eq(Math.round(n)) : undefined;
  }
  if (codec.kind === "real") {
    const n = typeof v === "number" ? v : Number(v);
    return Number.isFinite(n) ? term.eq(n) : undefined;
  }
  const idx = codec.lits?.get(String(v));
  if (idx === undefined) {
    return Z3.Bool.val(false);
  }
  return term.eq(idx);
}

/**
 * 把一个（可能带点路径的）字段名对齐到真实存在的根字段。
 *
 * 与运行期 `dispatch` 的 `resolveWire` 用同一份实现（`resolveFieldRef`）：
 * 编译期和运行期一旦漂移，就会出现「证明说可达、运行期取不到」。
 */
function rootOf(field: string, exists: (k: string) => boolean): string {
  return resolveFieldRef(field, exists).key;
}

function sanitize(s: string): string {
  return s.replace(/[^a-zA-Z0-9_]/g, "_");
}

export function buildQueries(
  compiled: {
    readonly table: Readonly<Record<string, FieldType>>;
    readonly producers: ReadonlyMap<string, readonly {
      readonly id: string;
      readonly inputs: Readonly<Record<string, SchemaRef>>;
      readonly deps?: readonly string[];
      readonly when?: Cond;
    }[]>;
    readonly requiredOutputs: readonly string[];
  },
  seeds: ReadonlySet<string>,
): CoverageQuery[] {
  /* 只有「字段确实可能缺值」才算必需 —— FieldType 的 nullish 直接表达这一点 */
  const requiresOf = (inputs: Readonly<Record<string, SchemaRef>>): string[] =>
    Object.entries(inputs)
      .filter(([, ref]) => toField(ref)?.nullish !== true)
      .map(([k]) => k);

  const producersOf = new Map<string, Array<{ id: string; when?: Cond; requires: string[] }>>();
  for (const [field, ps] of compiled.producers) {
    producersOf.set(
      field,
      ps.map((p) => ({
        id: p.id,
        ...(p.when ? { when: p.when } : {}),
        /*
         * 只有 `inputs`（要读的值）才算「产出该字段的前提」。
         *
         * `deps` 是纯依赖（判定真假 / 排序），**不进 requires**：
         * 它不阻碍节点执行 —— `{{#if x}}` 里 x 没值时条件为假、节点直接跳过，
         * 这本身是合法的分支，不该被当成「不可达」。
         */
        requires: requiresOf(p.inputs),
      })),
    );
  }

  return compiled.requiredOutputs.map((field) => ({
    table: compiled.table,
    field,
    producers: producersOf.get(field) ?? [],
    producersOf,
    seeds,
  }));
}

/* ────────────────────────── 互斥与覆盖（取代手写采样）────────────────────────── */

/**
 * 同一字段的多个生产者之间，用 SMT 证明「条件两两不相交」。
 *
 * ## 为什么不能手写采样
 *
 * 之前 `compile.ts` 里的 `findOverlap` 是**逐字段独立采样**：
 *
 *     for (const field of fields) {
 *       const hit = candidates(...).find(v => evalField(a, field, v) && evalField(b, field, v));
 *       if (hit === undefined) return undefined;   // 这个字段上无交集 → 判定整体不重叠
 *     }
 *
 * 三个正确性问题：
 *
 *   1. **跨字段条件被拆开判断**。`a==1 ∧ b==2` 与 `a==2 ∧ b==1` 在每个字段上
 *      都「有交集候选」，但联合起来不可能同时成立 —— 会被误报为冲突。
 *   2. **非 enum 字段根本不查**（`findGap` 里 `if (dom.kind !== "enum") continue`）。
 *   3. 采样只覆盖「条件里出现过的字面量」，条件之外的取值不参与。
 *
 * z3 是联合求解，三个问题一起消失。
 */
export interface MutualExclusionQuery {
  readonly table: Readonly<Record<string, FieldType | import("zod").ZodType>>;
  /** 同一个字段的全部生产者（>= 2 个才有必要查）。 */
  readonly producers: ReadonlyArray<{ readonly id: string; readonly when: Cond }>;
}

export interface MutualExclusionResult {
  /** 两两不相交（无冲突）。 */
  readonly exclusive: boolean;
  /** 若存在冲突：哪两个节点、在什么取值下同时成立。 */
  readonly conflict?: { readonly a: string; readonly b: string; readonly witness: string };
  readonly ms: number;
}

/** 证明给同一字段的多个生产者条件两两互斥。 */
export function proveMutualExclusion(
  q: MutualExclusionQuery,
): ResultAsync<MutualExclusionResult, Z3UnavailableError> {
  const t0 = Date.now();

  return getZ3().andThen((Z3) =>
    fromPromise(
      (async () => {
      const ctx = new CodecFactory(Z3, q.table);

      for (const p of q.producers) ctx.registerLiterals(p.when);

      /*
       * 互斥证明要成立的是「两个条件不可能同时为真」。
       * 编不出来的条件取 over（true），使条件**更大** ——
       * 更大的两个集合都不相交，原来的两个当然也不相交。
       * 用 under 会把「都不成立」误判成互斥，放行运行期必冲突的配置。
       */
      const unencodable = new Set<string>();

      for (let i = 0; i < q.producers.length; i++) {
        for (let j = i + 1; j < q.producers.length; j++) {
          const a = q.producers[i]!;
          const b = q.producers[j]!;

          const solver = new Z3.Solver();
          solver.set("timeout", 3000);
          solver.add(encodeCond(a.when, ctx, Z3, "over", unencodable));
          solver.add(encodeCond(b.when, ctx, Z3, "over", unencodable));
          for (const codec of ctx.codecs.values()) {
            for (const d of codec.domain) solver.add(d);
          }

          const r = await solver.check();
          if (r === "unsat") continue;

          if (r === "unknown") {
            return {
              exclusive: false,
              conflict: {
                a: a.id,
                b: b.id,
                witness: "求解超时 —— 无法证明互斥，按冲突处理（保守）",
              },
              ms: Date.now() - t0,
              ...noteList(unencodable),
            };
          }

          const m = await solver.model();
          return {
            exclusive: false,
            conflict: { a: a.id, b: b.id, witness: describeModel(ctx, m) },
            ms: Date.now() - t0,
            ...noteList(unencodable),
          };
        }
      }

      return { exclusive: true, ms: Date.now() - t0, ...noteList(unencodable) };
      })(),
      (e) => e as Z3UnavailableError,
    ),
  );
}

export interface ExhaustiveQuery {
  readonly table: Readonly<Record<string, FieldType | import("zod").ZodType>>;
  /** 同一字段的全部生产者。 */
  readonly producers: ReadonlyArray<{ readonly id: string; readonly when: Cond }>;
}

export interface ExhaustiveResult {
  /** 这些条件覆盖了全部可能取值（至少一个恒成立）。 */
  readonly exhaustive: boolean;
  /** 无法编码成 SMT 的条件（按 under 近似参与证明）。 */
  readonly unencodable?: readonly string[];
  /** 若未覆盖：一个「所有条件都不成立」的具体取值。 */
  readonly uncovered?: string;
  readonly ms: number;
}

/**
 * 证明多个生产者的条件**覆盖全部取值** —— 即不存在「谁都不生效」的情况。
 *
 * 只有必需字段才需要这条（可选字段允许没人产出）。
 *
 * 与手写 `findGap` 的区别：后者只检查 enum，int/float/str 一律跳过。
 * 这里用 `Not(Or(...whens))` 求 SAT，任何类型都能查。
 */
export function proveExhaustive(
  q: ExhaustiveQuery,
): ResultAsync<ExhaustiveResult, Z3UnavailableError> {
  const t0 = Date.now();

  return getZ3().andThen((Z3) =>
    fromPromise(
      (async () => {
      const ctx = new CodecFactory(Z3, q.table);

      for (const p of q.producers) ctx.registerLiterals(p.when);

      /*
       * 覆盖证明要成立的是 `c₁ ∨ … ∨ cₙ` 恒真。
       * 编不出来的条件取 under（false），使这个析取**更小** ——
       * 「更小的析取恒真」推得出「原来的恒真」。用 over 会假通过。
       */
      const unencodable = new Set<string>();

      const solver = new Z3.Solver();
      solver.set("timeout", 3000);
      solver.add(
        Z3.Not(
          Z3.Or(...q.producers.map((p) => encodeCond(p.when, ctx, Z3, "under", unencodable))),
        ),
      );
      for (const codec of ctx.codecs.values()) {
        for (const d of codec.domain) solver.add(d);
      }

      const r = await solver.check();
      if (r === "unsat") return { exhaustive: true, ms: Date.now() - t0, ...noteList(unencodable) };

      if (r === "unknown") {
        return {
          exhaustive: false,
          uncovered: "求解超时 —— 无法证明覆盖完整（保守判定为不完整）",
          ms: Date.now() - t0,
        };
      }

      const m = await solver.model();
      return {
        exhaustive: false,
        uncovered: describeModel(ctx, m),
        ms: Date.now() - t0,
        ...noteList(unencodable),
      };
      })(),
      (e) => e as Z3UnavailableError,
    ),
  );
}

/** 把 z3 模型翻译成「字段=取值」的可读形式。 */
function describeModel(
  ctx: CodecFactory,
  m: { eval: (e: unknown, complete?: boolean) => { toString(): string } },
): string {
  const parts: string[] = [];
  for (const codec of ctx.codecs.values()) {
    if (codec.kind === "set") {
      const present: string[] = [];
      for (const [key, b] of (codec.members as Map<string, unknown>) ?? new Map()) {
        if (String(m.eval(b, true)) === "true") present.push(key);
      }
      if (present.length > 0) parts.push(`${codec.field} ⊇ {${present.join(", ")}}`);
      continue;
    }
    const decoded = ctx.decode(codec, m.eval(codec.term, true));
    if (decoded !== undefined) parts.push(`${codec.field} = ${JSON.stringify(decoded)}`);
  }
  return parts.length > 0 ? parts.join(", ") : "（无法给出具体反例）";
}
