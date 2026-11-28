/**
 * **类型必须唯一确定** —— 空数组 / 空对象的推导。
 *
 * ## 背景
 *
 * `x = []` 的元素类型待定，这是**合法的中间状态**：另一个分支或后续
 * 语句可以把它解出来。
 *
 * ```text
 * if c { x = []; } else { x = [1,2,3]; }   →  x : array<int>   ✅
 * x = [];                                   →  元素类型无人指定   ❌
 * ```
 *
 * 早先有两个缺陷：
 *
 *   ① `declare` 用 `sameShape` 判冲突 —— 它不认识类型变量，返回
 *      `undefined`，于是 `array<?1>` 与 `array<int>` 被判成冲突，
 *      结果**依赖语句顺序**
 *   ② 「收敛后仍有未绑定变量要报错」只写在注释里，**从未实现**，
 *      于是 `x = []` 单独出现静默通过
 */
import { test } from "node:test";
import assert from "node:assert/strict";

import { parseFlow } from "../src/parser.ts";
import { checkFlow } from "../src/checker.ts";
import type { FlowContract } from "../../schema/src/field-types.ts";

const CONTRACT: FlowContract = {
  input: { kind: "object", fields: { n: { kind: "int" } } },
  output: { s: { kind: "str" } },
};

const errors = (src: string): string[] => {
  const p = parseFlow(src);
  if (p.errors.length > 0) return p.errors.map((e) => e.message);
  return checkFlow(p.file!, CONTRACT, "input").errors.map((e) => e.message);
};

const ok = (src: string) => assert.deepEqual(errors(src), [], `应当通过：\n${src}`);
const bad = (src: string, re: RegExp) => {
  const e = errors(src);
  assert.ok(e.length > 0, `应当报错：\n${src}`);
  assert.match(e.join("\n"), re);
};

/* ══════════════ 一、有上下文：合法 ══════════════ */

test("空数组：另一处给了元素类型 → 合法", () => {
  /*
   * 类型统一是**跨语句**的（不动点迭代），不依赖 if 是否成对出现。
   * 两条独立 if 与原来的 if/else 在这点上等价。
   */
  ok(`
if input.n > 0: x = [];
if !(input.n > 0): x = [1, 2, 3];
output.s = prompt \`\${len(x)}\`;
`);
});

/**
 * **顺序无关** —— 这是不动点迭代的全部意义。
 *
 * 早先 `x = []` 先出现会报「类型冲突」，`[1,2,3]` 先出现则通过。
 */
test("空数组：与语句顺序无关", () => {
  ok("x = [];\nx = [1, 2, 3];\noutput.s = prompt `${len(x)}`;");
  ok("x = [1, 2, 3];\nx = [];\noutput.s = prompt `${len(x)}`;");
});

test("空数组：`++` 从另一侧解出元素类型", () => {
  ok("x = [] ++ [1, 2, 3];\noutput.s = prompt `${len(x)}`;");
  ok("x = [1, 2, 3] ++ [];\noutput.s = prompt `${len(x)}`;");
});

test("空数组：赋给契约里已声明类型的字段 → 合法", () => {
  ok("output.s = prompt `${len([] )}`;");
});

/* ══════════════ 二、无上下文：必须报错 ══════════════ */

/**
 * 「所有类型必须被推出且唯一确定」—— 没有上下文时必须报。
 *
 * 早先这条**静默通过**，`x` 的类型停在 `array<?1>`。
 */
test("空数组：无人指定元素类型 → 报错", () => {
  bad("x = [];\noutput.s = prompt `y`;", /类型无法确定/);
});

test("空数组：`[] ++ []` 两边都空 → 报错", () => {
  bad("x = [] ++ [];\noutput.s = prompt `y`;", /无法解析|无法确定/);
});

/* ══════════════ 三、不动点必须收敛 ══════════════ */

/**
 * 回归：`declare` 曾用 `sameShape` 判断「有没有变」，而它对含类型变量的
 * 结构返回 `undefined` → 每轮都置 changed → 永不收敛（32 轮后报
 * 「类型推导未收敛」）。
 */
test("空数组：不动点能收敛（不会报未收敛）", () => {
  const e = errors("x = [];\nx = [1, 2, 3];\noutput.s = prompt `${len(x)}`;");
  assert.ok(
    !e.join("\n").includes("未收敛"),
    `不该报未收敛，实际：${e.join("\n")}`,
  );
});

/* ══════════════ 四、真实的类型冲突仍要报 ══════════════ */

test("类型冲突：真正不同的元素类型", () => {
  bad(
    "x = [1, 2, 3];\nx = [\"a\", \"b\"];\noutput.s = prompt `${len(x)}`;",
    /冲突/,
  );
});

test("类型冲突：int 与 str 的字段", () => {
  bad('x = 1;\nx = "s";\noutput.s = prompt `y`;', /冲突/);
});
/* ══════════════ 五、对象字面量：纯静态，不允许动态字典 ══════════════ */

/**
 * 语言没有动态字典 —— 对象的字段集必须在编译期**完全确定**。
 *
 * `x = {}` 之后取任何键都报错，所以「零字段对象」几乎从不等于作者的
 * 意图（要么漏了字段，要么想写 null）。与空数组不同，它没有「由其他
 * 分支补全」这回事：`{}` 与 `{a:1}` 字段集不同 → 冲突。
 */

test("空对象：单独出现 → 报错（不允许动态字典）", () => {
  const e = errors("x = {};\noutput.s = prompt `y`;");
  assert.ok(e.length > 0, "空对象应当报错");
  assert.match(e.join("\n"), /字段集为空|类型无法确定/);
});

test("空对象：取任意键 → 报错", () => {
  const e = errors("x = {};\noutput.s = prompt `${x.anything}`;");
  assert.ok(e.length > 0, "不许把空对象当字典用");
});

test("对象：正常字面量通过", () => {
  ok('x = {a: 1, b: "s"};\noutput.s = prompt `${x.b}`;');
});

test("对象：取不存在的键 → 报错（字段集静态可知）", () => {
  const e = errors("x = {a: 1};\noutput.s = prompt `${x.b}`;");
  assert.ok(e.length > 0, "x.b 不存在，必须报");
  assert.match(e.join("\n"), /无法解析|x\.b/);
});

test("对象：字段值待定（`{a: []}`）→ 报错", () => {
  const e = errors("x = {a: []};\noutput.s = prompt `y`;");
  assert.ok(e.length > 0);
  assert.match(e.join("\n"), /无法确定/);
});

test("对象：字段值可解（`{a: [1]}`）→ 通过", () => {
  ok("x = {a: [1]};\noutput.s = prompt `${len(x.a)}`;");
});

/**
 * `{}` 与 `{a:1}` 字段集不同 —— 这是**真冲突**，不是「空对象待补全」。
 *
 * 纯静态语言里，一个字段要么在所有分支都存在，要么就在类型上不存在。
 */
test("对象：两处字段集不同 → 冲突", () => {
  const e = errors(`
if input.n > 0: x = {};
if !(input.n > 0): x = {a: 1};
output.s = prompt \`y\`;
`);
  assert.ok(e.length > 0, "字段集不同必须报冲突");
});

test("对象：两处完全一致 → 通过", () => {
  ok(`
if input.n > 0: x = {a: 1};
if !(input.n > 0): x = {a: 2};
output.s = prompt \`\${x.a}\`;
`);
});
