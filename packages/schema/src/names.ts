/**
 * **全局名空间守卫** —— 一切名字的唯一登记处。
 *
 * ## 为什么需要
 *
 * 这个语言里同时存在着好几类名字：
 *
 *   | 类别 | 例子 | 谁能用 |
 *   |---|---|---|
 *   | 内建函数 | `len` / `subsetOf` | flow + 模板 |
 *   | 宿主 function | `kb.search` | 仅 flow 语句 |
 *   | 宿主 helper | `fmtDate` | 仅模板 |
 *   | 模板块关键字 | `if` / `for` / `else` / `endif` | 仅模板 |
 *   | 用户字段 / 变量 | `planning` / `ok` / `input` | 仅 flow |
 *
 * 早先它们**分布在四个互不通信的注册表里**，重名完全没人管：
 *
 *   defineFunction("len", …)     静默被内建覆盖
 *   defineHelper("len", …)       静默被内建覆盖
 *   defineHelper("if", …)        模板解析器永远走不到它
 *   output.text = …              与 helper 同名则语义含糊
 *
 * 「注册了但永远不生效」是最难排查的一类 bug —— 源码看起来对，
 * 行为却按另一套走。所以必须**在注册期一次性拒掉**。
 *
 * ## 设计
 *
 * 一个进程级的 `Map<name, Owner>`。任何一方要占一个名字，先来这里登记；
 * 已被**别人**占了就抛错。同一方重复登记也抛错（防止两份实现互相覆盖）。
 *
 * 名字的「形态」也校验：`function` 允许 `a.b` 点分（`kb.search`），
 * 而 helper / 变量是裸标识符 —— 因为模板把 `.` 当路径分隔符。
 */

/** 一个名字的归属类别。 */
export type NameOwner =
  /** 语言内建函数（`len` / `subsetOf`）。 */
  | "builtin"
  /** 宿主注册的 flow function（可点分：`kb.search`）。 */
  | "function"
  /** 宿主注册的模板 helper（裸标识符）。 */
  | "helper"
  /** 模板块关键字（`if` / `for` / `else` / `endif` …）。 */
  | "template-keyword"
  /** 用户声明的字段 / 局部变量。 */
  | "variable";

/** 冲突详情。 */
export interface NameConflict {
  readonly name: string;
  /** 已占用它的类别。 */
  readonly existing: NameOwner;
  /** 现在想占用它的类别。 */
  readonly incoming: NameOwner;
}

/**
 * 各类别自己的名字集合 —— 用于「同一类别内是否重复」的判定。
 *
 * 之所以不只用一个 Map：类别之间要**互斥**，但「同一类别重复注册」
 * 和「跨类别撞名」是两种不同的错误，报错文案不同。
 */
const OWNERS = new Map<string, NameOwner>();

/** 裸标识符（不能有点，不能有空格）。 */
const BARE_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;

/** 允许点分的名字（function 的命名空间）。 */
const DOTTED_NAME = /^[A-Za-z_][A-Za-z0-9_]*(\.[A-Za-z_][A-Za-z0-9_]*)*$/;

/** 各类别对名字形态的要求。 */
function patternOf(owner: NameOwner): RegExp | null {
  switch (owner) {
    /*
     * helper 必须裸名：模板把 `.` 当路径分隔符（`a.b x` 会解析成
     * 「在 a 上取 b 再调用」），所以 `defineHelper("a.b", …)` 永远不可达。
     */
    case "helper":
    case "template-keyword":
    case "builtin":
    case "variable":
      return BARE_NAME;
    /* function 可以是 `kb.search` 这种命名空间形式 */
    case "function":
      return DOTTED_NAME;
  }
}

/**
 * 尝试占用一个名字。
 *
 * @returns `null` 表示成功；否则是冲突详情（**调用方决定抛不抛**）。
 *
 * ## 为什么返回而不是直接 throw
 *
 * 注册表（helpers / fn-registry）希望在**注册期**抛错；而编译期的
 * 字段声明希望把冲突收集成**诊断**继续往下走（一次报全部）。
 * 两者都需要这个判定，但错误处理方式不同。
 */
export function claimName(name: string, owner: NameOwner): NameConflict | null {
  const existing = OWNERS.get(name);

  if (existing !== undefined && existing !== owner) {
    return { name, existing, incoming: owner };
  }
  if (existing === owner) {
    /* 同一类别重复登记：也是冲突（两份实现互相覆盖） */
    return { name, existing, incoming: owner };
  }
  return null;
}

/** 真正登记（调用前应先 `claimName` 通过）。 */
export function registerName(name: string, owner: NameOwner): void {
  OWNERS.set(name, owner);
}

/** 名字属于谁（未登记返回 undefined）。 */
export function ownerOf(name: string): NameOwner | undefined {
  return OWNERS.get(name);
}

/** 名字的形态是否合法（按类别）。 */
export function isValidName(name: string, owner: NameOwner): boolean {
  const p = patternOf(owner);
  return p === null ? true : p.test(name);
}

/** 清空（仅测试用）。 */
export function resetNames(): void {
  OWNERS.clear();
}

/**
 * 把一个名字登记进来，**失败就抛错** —— 注册表用的便捷入口。
 *
 * 错误文案会说明「谁占了」「为什么不行」，比一行「重复注册」有用得多。
 */
export function claimOrThrow(name: string, owner: NameOwner): void {
  if (!isValidName(name, owner)) {
    throw new Error(
      `${ownerLabel(owner)} 名 "${name}" 不合法：` +
        (owner === "function"
          ? "只允许字母/数字/下划线与点（如 kb.search）"
          : "只允许字母/数字/下划线（不能含点 —— 模板把 . 当路径分隔符）"),
    );
  }

  const conflict = claimName(name, owner);
  if (conflict) {
    throw new Error(
      conflict.existing === conflict.incoming
        ? `${ownerLabel(owner)} "${name}" 重复注册 —— 检查是否有两个模块用了同一个名字`
        : `名字 "${name}" 已被「${ownerLabel(conflict.existing)}」占用，不能再用作${ownerLabel(conflict.incoming)}`,
    );
  }

  registerName(name, owner);
}

/** 类别的人话名（错误文案用）。 */
function ownerLabel(owner: NameOwner): string {
  switch (owner) {
    case "builtin":
      return "内建函数";
    case "function":
      return "函数";
    case "helper":
      return "模板 helper";
    case "template-keyword":
      return "模板关键字";
    case "variable":
      return "字段/变量";
  }
}

/** 导出供文案复用。 */
export { ownerLabel };