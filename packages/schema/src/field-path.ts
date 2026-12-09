/**
 * 字段路径的解析：把「带点路径」对齐到「真实存在的字段名」。
 *
 * ## 为什么需要
 *
 * 同一份数据在三个地方用不同的键空间：
 *
 *   world（运行时存储）  生产者声明的整字段键   `feedback.context`（一个对象存一份）
 *   模板（作者书写）      任意深度的路径         `feedback.context.scope.planName`
 *   场景契约             按路径查类型          同上
 *
 * world 里**不会**为每个叶子路径各存一份 —— 那会把一个对象拆成上百个键，
 * 破坏「一个字段一个生产者」的 write-once 语义。所以「模板路径」与
 * 「world 键」之间的关系是**最长前缀**：
 *
 *   feedback.context.scope.planName
 *     → 命中 world 字段 `feedback.context`
 *     → 剩余路径 ["scope", "planName"]，沿它下钻取值
 *
 * ## 为什么必须共用一份实现
 *
 * 这个匹配有两个使用时机：
 *
 *   编译期（compile.ts）  判断「这个路径指向的字段类型是什么」→ 做类型校验
 *   运行期（dispatch.ts） 判断「这个路径的当前值是什么」→ 决定节点能否执行
 *
 * 两者必须**完全一致**。一旦漂移，就会出现「编译期认为类型对、运行期取不到值」
 * —— 那是最难排查的一类 bug：定义能发布、测试能过，线上却静默渲染成空。
 *
 * 所以匹配规则只在这里定义一次，两边都调用它。
 */

import type { FieldType, DerivedType } from "./field-type.js";

/**
 * 把 `arr[0]` / `m[1:2]` 这类**下标语法**归一成点分路径（`arr.0`）。
 *
 * ## 为什么在路径层做，而不是让每个消费者各自处理
 *
 * 字段路径有三个消费者：编译期类型下钻（`typeAtPath`）、运行期取值
 * （`drillValue`）、以及 world 的最长前缀匹配（`resolveFieldRef`）。
 * 三者都只认「点分段」。如果让 `[0]` 各自处理，很容易出现
 * 「类型查得到、运行期取不到」—— 那是最难排查的一类 bug。
 *
 * 所以在**进入这三者之前**统一归一化一次：
 *
 *   `feedback.context.facts[0].title` → `feedback.context.facts.0.title`
 *
 * ## 只处理字面量下标
 *
 * `arr[i]`（变量下标）不是静态路径，归一化不了 —— 原样保留，交给调用方
 * 当普通字段名处理（通常会被判「字段不存在」）。本项目的模板与 assign
 * 目标里的下标都是字面量，够用。
 *
 * 切片（`arr[1:3]`）同理保留原样：它不是一个「位置」，而是一段范围，
 * 没有对应的点分形式。
 */
export function normalizeIndexPath(field: string): string {
  if (!field.includes("[")) return field;
  return field.replace(/\[(\d+)\]/g, ".$1");
}

export interface FieldRef {
  /** world / 字段表里真实存在的字段名。 */
  readonly key: string;
  /** 命中前缀之后剩下的路径段（可能为空）。 */
  readonly rest: readonly string[];
}

/**
 * 按**最长前缀**把一个字段路径解析成「真实字段 + 剩余路径」。
 *
 * @param field  可能带点的路径（`feedback.context.scope.planName`）
 * @param exists 判断某个名字是否是真实字段（编译期查字段表，运行期查 world）
 *
 * 找不到任何前缀时，返回**原字段 + 空剩余路径** —— 交给调用方按
 * 「字段不存在」处理（编译期报 unknown-field，运行期填 null / 等待）。
 */
export function resolveFieldRef(
  rawField: string,
  exists: (key: string) => boolean,
): FieldRef {
  const field = normalizeIndexPath(rawField);
  if (exists(field)) return { key: field, rest: [] };

  const parts = field.split(".");
  for (let i = parts.length - 1; i > 0; i--) {
    const key = parts.slice(0, i).join(".");
    if (exists(key)) return { key, rest: parts.slice(i) };
  }

  return { key: field, rest: [] };
}

/**
 * 沿路径下钻一个值。任一段不存在（或中途不是对象）就返回 undefined。
 *
 * 注意：**下钻到 null 是正常的**（`value` 本身是 null，或某段是 null）。
 * 这里返回 undefined 只表示「路径走不通」，调用方据此区分
 * 「没有这个字段」与「字段有值是 null」。
 */
export function drillValue(value: unknown, rest: readonly string[]): unknown {
  let cur: unknown = value;
  for (const seg of rest) {
    if (cur === null || cur === undefined) return undefined;
    if (typeof cur !== "object") return undefined;
    cur = (cur as Record<string, unknown>)[seg];
  }
  return cur;
}


/* ══════════════ 类型下钻 ══════════════ */

/**
 * 按点路径下钻取类型。
 *
 * ## 三条规则
 *
 * | 当前类型 | 路径段 | 下一层 | 之后是否可空 |
 * |---|---|---|---|
 * | `object` | `foo` | `fields.foo` | 沿用字段自己的 nullish |
 * | `array` | 纯数字 | `items` | **强制可空** |
 * | `array` | 其它 | `items` 后重新解析该段（隐式穿透） | **强制可空** |
 *
 * ## 为什么穿过 array 之后一律可空
 *
 * 数组**编译期无法保证路径存在**：
 *
 *   `messages` 是 array，`messages[0].content` 在空数组上取不到；
 *   `messages.content`（隐式穿透）同样。
 *
 * 所以一旦穿过，之后**每层都标记 nullish** —— 即使目标字段本身声明为非空，
 * 从路径角度看它仍是「可能取不到」。这不是保守，是准确：
 * 模板渲染取不到就是空串；类型若写成非空，z3 会认为「必须等它有值」而误报。
 *
 * ## `$` 语法
 *
 * `messages.$` → `items`，**不额外加 nullable** —— 调用方在说「我要元素类型」
 * （用于 `{{#each}}` 建立作用域），不是在取一个值。
 */
/**
 * 在类型结构里沿路径下钻。**核心实现**，工作于 `DerivedType`（容器里可含
 * 类型变量）—— 这样推导期和最终期都能用。对外暴露两个强类型包装：
 * `typeAtPathTolerant`（FieldType 域）与 `derivedAtPath`（推导期域）。
 */
function drillPath(
  root: DerivedType | undefined | null,
  rawPath: string,
): DerivedType | null {
  if (!root) return null;

  let cur: DerivedType = root;
  /** 已经穿过 array —— 之后每层都要变 nullable。 */
  let weakened = false;

  /* `facts[0].title` 与 `facts.0.title` 等价，统一成后者再切段 */
  const segs = normalizeIndexPath(rawPath).split(".").filter((x) => x.length > 0);

  for (let i = 0; i < segs.length; i++) {
    const seg = segs[i]!;

    /*
     * `$` = 取元素本身（`{{#each}}` 建立作用域用）。
     *
     * **不标记 weakened** —— 调用方要的是「元素是什么类型」，
     * 不是在「取一个可能不存在的值」。空数组时 each 不执行，
     * 但元素类型依然确定。
     */
    if (seg === "$") {
      if (cur.kind === "array") {
        cur = cur.items;
        continue;
      }
      return null;
    }

    switch (cur.kind) {
      case "object": {
        const next = cur.fields[seg];
        if (!next) return null;
        /*
         * 父对象可空 → 子字段必然可能取不到（父是 null 时下钻直接失败）。
         * 这正是 `profile.lectures` 的形态：`profile` 是 nullish object，
         * 那 `profile.lectures` 就必须是 nullable，否则编译期会把它当
         * 「必须等它有值」，误报覆盖不全。
         */
        if (cur.nullish === true) weakened = true;
        cur = next;
        break;
      }
      case "array":
        if (/^\d+$/.test(seg)) {
          cur = cur.items;
          weakened = true;
          break;
        }
        /*
         * 隐式穿透：换成 items，**不推进 i**，下一轮用同一段继续解析。
         *   messages.content → items(object) → content(str)
         */
        cur = cur.items;
        weakened = true;
        i--;
        break;
      default:
        /* 叶子类型后面不能再有点路径 */
        return null;
    }
  }

  /* 类型变量没有 nullish 概念，原样返回（推导期会继续解它） */
  if (cur.kind === "typevar") return cur;
  return weakened ? { ...cur, nullish: true } : cur;
}

/**
 * 最终类型域下钻（`FieldType`）。
 *
 * 内部 `drillPath` 产出 `DerivedType`；对纯 `FieldType` 输入，结果里不会
 * 出现类型变量，所以收窄回 `FieldType` 是**安全的**（结构确凿）。
 */
export function typeAtPathTolerant(
  root: FieldType | undefined | null,
  rawPath: string,
): FieldType | null {
  return drillPath(root, rawPath) as FieldType | null;
}

/** 推导期下钻（容器里可能含类型变量）—— 供 `typeOfAst` 用。 */
export function derivedAtPath(
  root: DerivedType | undefined | null,
  rawPath: string,
): DerivedType | null {
  return drillPath(root, rawPath);
}

