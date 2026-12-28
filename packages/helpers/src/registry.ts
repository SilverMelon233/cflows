import { claimOrThrow, zodDef, type InvariantError } from "@silvermelon233/cflows-schema";
import { err, ok, type Result } from "neverthrow";


export type HelperFn = (...args: unknown[]) => unknown;
export type Helpers = Record<string, HelperFn>;

/*
 * ## 全局 helper 注册表
 *
 * 目标：**一次注册，全局可用**。
 *
 *   export const trim = defineHelper("trim", (v) => ...);
 *
 * 写这一行就够了 —— 别处的模板可以直接 `{{trim x}}`，不需要谁再传
 * `helpers` 选项。和 `defineFunction` 同构：模块顶层调用即注册。
 *
 * ## 为什么不是「写函数 + 另写登记表」
 *
 * 之前是两处：`export function trim(...)` 加 `RENDER_HELPERS` 里再来一行
 * `trim: wrap(trim)`。漏掉第二处，函数就静默不可用（模板跑到那一步才报
 * `Missing helper`）。定义即注册之后，**没有第二处可漏**。
 *
 * ## 为什么重名要 throw
 *
 * 固定顺序加载时，后者会静默覆盖前者 —— 行为和源码看起来的不一致，
 * 排查成本极高。注册期直接炸掉。
 */
const helperRegistry = new Map<string, HelperFn>();


/**
 * 全局 helper 的**稳定快照**（惰性构建，`defineHelper` 时失效）。
 *
 * 调用方（模板渲染器）可能缓存「helper 集合」—— 如果每次调用都返回
 * 新对象，那类缓存会永远失效。所以这里缓存住引用。
 */
let globalHelpers: Helpers | null = null;

/**
 * 注册一个模板 helper，返回**原函数**（保留完整签名）。
 *
 * 泛型 `F extends (...args: never[]) => unknown` 是这里的关键：
 *
 *   - `never[]` 让任意具体参数列表的函数都能传入（contravariance 上安全）
 *   - 返回值是 `F` 本身，所以调用方仍享有精确的类型与返回值类型
 *
 * 若签名写成 `fn: HelperFn`（即 `(...args: unknown[]) => unknown`），
 * 一个 `(course: CourseData, t: string) => CoursePlan[]` 传不进来 ——
 * 参数类型不兼容（unknown 不能当 CourseData 用）。
 */
/**
 * helper 的**类型声明**：入参 + 返回，全部用 **zod** 写。
 *
 * ## 为什么用 zod 而不是 FieldType
 *
 * FieldType 是本项目的字段类型描述，它是**刻意受限**的：只有 str / int /
 * float / bool / enum / array / object / map 八种，且 `object` 必须列出
 * 全部键（`fields: {}` 就是「任意对象」——等于 any，是弱类型）。
 *
 * helper 的真实入参常常是复杂结构：
 *
 *   filterPlans(course: CourseData, ...)   CourseData 有十几个可选字段
 *   profileDiag(profile)                   profile.subject[].optionList[].xxx
 *
 * 用 FieldType 表达要么写不全、要么写成 `fields: {}` 的空壳。
 * zod 天然支持可选键、union、嵌套、数组 —— **没有信息损失**。
 *
 * ## 多态怎么办
 *
 * `len(v)` 既能收数组也能收字符串 → `z.union([z.array(z.unknown()), z.string()])`。
 * 注意 zod 里可以用 `z.unknown()` 表达「元素类型不重要」，但**参数位置本身
 * 必须是具体形状**（数组 / 字符串 / 对象…），不存在「整个参数是 any」。
 */
export interface HelperTypes {
  /**
   * 每个形参的 schema，按位置对应。
   *
   * **可以是任意 zod 类型，包括 `z.any()` / `z.unknown()`** ——
   * helper 的输入本就常常是泛型的（`or(x, fallback)` 接受任何值、
   * `len(v)` 接受数组/字符串/对象），强行要求具体形状只会逼出假的 union。
   *
   * 输入的宽松不影响安全：真正参与模板类型推导的是 `returns`。
   */
  readonly args: readonly import("zod").ZodType[];
  /**
   * 变长参数的类型（`{{and a b c d}}` 的第 3 个及之后）。
   *
   * 不写就是**不定长**：模板传的超出声明的实参会被拒。
   * 写了则「第 args.length+1 个起全部按这个类型校验」。
   */
  readonly rest?: import("zod").ZodType;
  /**
   * 返回类型 —— **必须是具体类型，不许 any / unknown**。
   *
   * 为什么输入可以宽、输出必须窄：helper 的返回值会作为外层 helper 的实参
   * （`{{join (courseTypes course)}}`），它的类型决定外层能不能通过校验。
   * 返回 any 等于让整条链路的类型推导失效。
   */
  readonly returns: import("zod").ZodType;
}

const helperTypes = new Map<string, HelperTypes>();

/**
 * 查一个 helper 声明的类型（编译期类型检查用）。
 *
 * 返回 `Result`：`Err` 表示这个名字没有注册 —— 调用方在编译期把它
 * 转成「未知函数或 helper」这类**诊断**，不是静默跳过。
 *
 * 只想知道「有没有」时用 `hasHelper()`，别为了布尔判断解包。
 */
export function helperTypeOf(name: string): Result<HelperTypes, InvariantError> {
  const t = helperTypes.get(name);
  return t ? ok(t) : err(`helper 未注册：${name}`);
}

/** 全部 helper 的类型声明（编辑器 / 校验用）。 */
export function helperTypesAll(): ReadonlyMap<string, HelperTypes> {
  return helperTypes;
}

/**
 * 一个 helper 的**完整信息**：名字 + 实现 + 类型声明。
 *
 * 这是「取到它们的全部信息」的入口 —— 编辑器要列清单、文档要生成签名、
 * 发布校验要核对参数，都从这里取。
 */
export interface RegisteredHelper {
  readonly name: string;
  readonly fn: HelperFn;
  readonly types: HelperTypes;
}

/** 全部 helper 的完整信息（按名字排序，输出稳定）。 */
export function listHelpers(): RegisteredHelper[] {
  return [...helperRegistry.entries()]
    .map(([name, fn]) => {
      const types = helperTypes.get(name);
      return types ? { name, fn, types } : null;
    })
    .filter((x): x is RegisteredHelper => x !== null)
    .sort((a, b) => a.name.localeCompare(b.name));
}

/** 取一个 helper 的完整信息。 */
export function getHelper(name: string): Result<RegisteredHelper, InvariantError> {
  const fn = helperRegistry.get(name);
  const types = helperTypes.get(name);
  if (!fn || !types) return err(`helper 未注册：${name}`);
  return ok({ name, fn, types });
}

/**
 * 生成 helper 的**可读签名**（文档 / 错误提示用）。
 *
 *     join(list: array, sep: string) -> string
 *
 * 参数类型名由 zod schema 粗粒度推断（只区分大类），够用于提示。
 */
export function helperSignature(name: string): Result<string, InvariantError> {
  const r = getHelper(name);
  if (r.isErr()) return err(r.error);
  const h = r.value;
  const argNames = h.types.args.map((a, i) => `arg${i + 1}: ${zodKind(a)}`);
  if (h.types.rest) argNames.push(`...rest: ${zodKind(h.types.rest)}`);
  return ok(`${name}(${argNames.join(", ")}) -> ${zodKind(h.types.returns)}`);
}

/** zod schema 的粗粒度类型名（只用于提示，不参与校验）。 */
function zodKind(schema: import("zod").ZodType): string {
  return zodDef(schema)?.type ?? "unknown";
}

/** 若 schema 是 any / unknown（含被它们包裹），返回其种类名；否则返回 null。 */
function looseKindOf(schema: import("zod").ZodType): string | null {
  const t = zodDef(schema)?.type;
  if (t === "any") return "z.any()";
  if (t === "unknown") return "z.unknown()";
  return null;
}

/**
 * 若 schema 是 union / 可选（等价于 `T | undefined`），返回描述；否则 null。
 *
 * ## 为什么禁止
 *
 * helper 的返回值会参与外层调用的类型推导（`{{join (or a b)}}`）。
 * 返回 union 意味着「类型不确定」，那么外层的参数校验只能放行 —— 等于失效。
 * 而且 union 一旦开了口子，很快会演变成 `string | number | array | ...`
 * 的万能类型，和 any 没有区别。
 *
 * 返回类型必须**单一确定**。需要多态就拆成多个 helper（如 `or` 只做字符串、
 * `any` 只做布尔判断），让每个 helper 的语义和类型都清晰。
 */
function unionKindOf(schema: import("zod").ZodType): string | null {
  const d = zodDef(schema);
  const t = d?.type;
  if (t === "union") return "z.union(...)";
  if (t === "optional") return "z.optional(...)（等价于 T | undefined）";
  /*
   * `z.string().nullable()` 的 def.type 是 "nullable"，必须单独认。
   * 它等价于 `string | null` —— 同样是 union。
   */
  if (t === "nullable") return "z.nullable(...)（等价于 T | null）";
  /*
   * `z.string().default("")` 的 def.type 是 "default" —— 输出侧它意味着
   * 「入参缺失时补默认值」，对 helper 返回值来说是多余的间接层，一并拒绝。
   */
  if (t === "default") return "z.default(...)（带默认值的包装）";
  /*
   * `z.null()` 本身就是 null —— helper 返回 null 会让模板里的后续判断全部
   * 落空（{{#if}} 判假、{{x.y}} 取不到），而且调用方无法区分
   * 「没有值」和「有值是 null」。
   */
  if (t === "null") return "z.null()";
  return null;
}

/**
 * 把强类型 helper 函数收成注册表的通用签名 `HelperFn`。
 *
 * `F` 的形参是 `never[]`（逆变），`HelperFn` 要接受 `unknown[]` —— 两者
 * 在编译期不重叠，但运行时是**同一个函数对象**（实参由调用点按声明校验过）。
 * 收在这一处 cast，其余代码不碰。
 */
function asHelperFn(fn: (...args: never[]) => unknown): HelperFn {
  return fn as unknown as HelperFn;
}

export function defineHelper<F extends (...args: never[]) => unknown>(
  name: string,
  fn: F,
  types: HelperTypes,
): F {
  /*
   * Handlebars 把 `.` 当路径分隔符：注册 `a.b` 之后模板里写 `{{a.b x}}`
   * 会被解析成路径 `b on a`，永远找不到 helper（实测 `Missing helper: "a.b"`）。
   * 所以在注册期就拒绝，而不是等模板跑到那一步。
   */
  if (name.includes(".")) {
    throw new Error(`模板 helper 名不能含「.」：${name}（会被当成路径分隔符）`);
  }

  /*
   * 类型声明必须**覆盖所有必填形参**。
   *
   * `fn.length` 只数到第一个带默认值的参数为止（`join(list, sep = ", ")`
   * 的 length 是 1），所以不能直接比相等。规则：
   *
   *   声明的个数 >= fn.length    —— 必填参数一个不漏
   *
   * 多声明的位置对应「有默认值的可选参数」或「模板可能传入的额外实参」。
   */
  if (types.args.length < fn.length) {
    throw new Error(
      `模板 helper ${name} 的类型声明不全：` +
        `函数有 ${fn.length} 个必填形参，只声明了 ${types.args.length} 个类型`,
    );
  }
  const isZod = (x: unknown): boolean =>
    !!x && typeof (x as { safeParse?: unknown }).safeParse === "function";

  for (const [i, a] of types.args.entries()) {
    if (!isZod(a)) {
      throw new Error(
        `模板 helper ${name} 的第 ${i + 1} 个参数类型声明不合法 —— 必须是 zod schema`,
      );
    }
  }
  if (types.rest !== undefined && !isZod(types.rest)) {
    throw new Error(`模板 helper ${name} 的 rest 类型声明不合法 —— 必须是 zod schema`);
  }

  /*
   * 返回类型必须是具体类型。
   *
   * 输入宽（any）是无害的：它只影响「能不能传进来」。
   * 但返回 any 会让 `{{join (or a b)}}` 这类嵌套调用的类型推导失效 ——
   * 外层 helper 的参数校验从此形同虚设，而且不会报错。
   */
  const loose = looseKindOf(types.returns) ?? unionKindOf(types.returns);
  if (loose) {
    throw new Error(
      `模板 helper ${name} 的返回类型是 ${loose} —— 不允许。` +
        `输入可以任意（含 z.any()），但返回必须是**单一确定**的类型` +
        `（str / number / boolean / array / object…，不许 any / unknown / union / optional）`,
    );
  }
  if (helperRegistry.has(name)) throw new Error(`模板 helper ${name} 重复注册`);

  /*
   * **全局名空间**：不能与内建函数 / function / 变量 / 模板关键字重名。
   *
   * 早先这些名字分布在互不通信的注册表里，于是：
   *
   *   defineHelper("len", …)   静默被内建覆盖（永远不生效）
   *   defineHelper("if", …)    模板解析器永远走不到它
   *
   * 「注册了但永远不生效」是最难排查的 bug，所以注册期直接拒。
   */
  claimOrThrow(name, "helper");
  helperRegistry.set(name, asHelperFn(fn));
  helperTypes.set(name, types);
  globalHelpers = null;
  return fn;
}

/**
 * **`defineBuiltin`** —— 内置函数注册（新名）。
 *
 * 旧名 `defineHelper` 的语义已改为「内置函数」：
 * TS 写的、全局可用的模板函数。与之并列的是用 prompt 语言定义的 `promptfn`
 * （每个 flow 自带，动态编译）。
 *
 * 保留 `defineHelper` 作为弃用别名，避免生态里已有调用突然断。
 */
export const defineBuiltin = defineHelper;

/** 已注册的 helper 名字（供发布期校验模板引用）。 */
export function helperNames(): string[] {
  return [...helperRegistry.keys()];
}

export function hasHelper(name: string): boolean {
  return helperRegistry.has(name);
}

/** 纯数据视图（name → fn）。同一批注册返回同一个引用。 */
export function helperMap(): Helpers {
  globalHelpers ??= Object.fromEntries(helperRegistry);
  return globalHelpers;
}

/** 清空 `helperMap()` 的快照缓存（下次调用会重建）。 */
export function resetHelperSnapshot(): void {
  globalHelpers = null;
}
