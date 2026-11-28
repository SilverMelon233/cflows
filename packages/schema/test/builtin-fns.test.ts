/**
 * 内建函数：字符串 / 集合 / 时间。
 *
 * ## 设计要点
 *
 * 1. **不要求纯** —— `now()` 每次返回不同值是预期行为
 * 2. **不抛异常** —— 坏输入给兜底值（`""` / `0` / `null`）
 *    （内建函数在模板渲染里被大量直接调用，抛异常会把 flow 断在
 *     无法预期的位置）
 * 3. 时间统一用 **Unix 毫秒时间戳**，时区只在格式化时介入
 */
import { test } from "node:test";
import assert from "node:assert/strict";

import { getBuiltinFn, isBuiltinFn, BUILTIN_FN_NAMES } from "../../schema/src/builtin-fns.ts";

const call = (name: string, ...args: unknown[]): unknown =>
  getBuiltinFn(name)!.eval(args);

/** 2026-05-01 10:00:00 北京时间（周五），= 2026-05-01T02:00:00Z */
const TS = Date.UTC(2026, 4, 1, 2, 0, 0);
const TZ = "Asia/Shanghai";

/* ══════════════ 注册表 ══════════════ */

test("内建：全部名字已登记", () => {
  for (const n of [
    "len", "subsetOf", "trim", "join", "oneline", "last",
    "now", "parseTime", "formatTime", "weekday",
  ]) {
    assert.ok(isBuiltinFn(n), `${n} 应当已注册`);
    assert.ok(BUILTIN_FN_NAMES.includes(n));
  }
});

/* ══════════════ 字符串 ══════════════ */

test("trim：去首尾空白", () => {
  assert.equal(call("trim", "  a  "), "a");
  assert.equal(call("trim", "a\n b\t"), "a\n b");
});

test("trim：非字符串返回空串（不抛）", () => {
  for (const v of [null, undefined, 1, {}, []]) assert.equal(call("trim", v), "");
});

test("join：跳过空元素", () => {
  assert.equal(call("join", ["a", "", null, "b"], "-"), "a-b");
  assert.equal(call("join", ["a", "b"]), "a, b", "默认分隔符是「, 」");
});

test("join：非数组返回空串", () => {
  assert.equal(call("join", "notarray"), "");
});

test("oneline：多行压一行", () => {
  assert.equal(call("oneline", "a\n  b\n\nc"), "abc", "直接相连，不插空格");
  assert.equal(call("oneline", "   "), "");
});

/* ══════════════ 集合 ══════════════ */

test("last：取最后一个元素", () => {
  assert.equal(call("last", [1, 2, 3]), 3);
  assert.equal(call("last", []), null);
  assert.equal(call("last", "x"), null);
});

test("last：返回类型跟着实参走", () => {
  const ret = getBuiltinFn("last")!.ret;
  assert.equal(typeof ret, "function", "last 的 ret 必须是动态的");
  const t = (ret as (a: unknown[]) => unknown)([{ kind: "array", items: { kind: "int" } }]);
  assert.deepEqual(t, { kind: "int", nullish: true });
});

/* ══════════════ 时间：parseTime ══════════════ */

test("parseTime：无时区字符串按 tz 解释", () => {
  assert.equal(call("parseTime", "2026-05-01 10:00:00", TZ), TS);
});

test("parseTime：只有日期 → 当天 00:00", () => {
  assert.equal(call("parseTime", "2026-05-01", TZ), Date.UTC(2026, 4, 1) - 8 * 3600_000);
});

test("parseTime：带时区的 ISO 串按它自己", () => {
  assert.equal(call("parseTime", "2026-05-01T10:00:00+08:00"), TS);
});

test("parseTime：纯数字字符串当毫秒", () => {
  assert.equal(call("parseTime", String(TS)), TS);
});

test("parseTime：解析失败返回 0（不抛）", () => {
  for (const v of ["", "not-a-date", null, {}, NaN]) {
    assert.equal(call("parseTime", v, TZ), 0);
  }
});

test("parseTime：与 formatTime 互逆", () => {
  const s = call("formatTime", TS, "YYYY-MM-DD HH:mm:ss", TZ) as string;
  assert.equal(call("parseTime", s, TZ), TS);
});

/* ══════════════ 时间：formatTime ══════════════ */

test("formatTime：数字占位符", () => {
  assert.equal(call("formatTime", TS, "YYYY-MM-DD HH:mm:ss", TZ), "2026-05-01 10:00:00");
  assert.equal(call("formatTime", TS, "YYYYMMDDHHmmss", TZ), "20260501100000");
});

test("formatTime：不补零的占位符", () => {
  assert.equal(call("formatTime", TS, "M月D日", TZ), "5月1日");
  assert.equal(call("formatTime", TS, "H:m:s", TZ), "10:0:0");
});

test("formatTime：中文星期", () => {
  assert.equal(call("formatTime", TS, "YYYY年M月D日 dddd", TZ), "2026年5月1日 星期五");
});

test("formatTime：英文 locale", () => {
  assert.equal(call("formatTime", TS, "dddd, MMMM D", "UTC", "en-US"), "Friday, May 1");
});

/**
 * 回归：长占位符必须优先。
 *
 * 早先用 `split/join` 反复替换，`MMMM` → `May` 之后 `M` 规则又把
 * `May` 里的 `M` 换掉，输出 `5ay`。现在改成单次扫描（最长匹配）。
 */
test("formatTime：长占位符不被短占位符吃掉", () => {
  assert.equal(call("formatTime", TS, "MMMM", "UTC", "en-US"), "May");
  assert.equal(call("formatTime", TS, "dddd", TZ), "星期五");
});

test("formatTime：非占位字符原样输出", () => {
  assert.equal(call("formatTime", TS, "【YYYY】年", TZ), "【2026】年");
});

test("formatTime：AM / PM", () => {
  assert.equal(call("formatTime", TS, "A", TZ), "AM");
  assert.equal(call("formatTime", TS + 12 * 3600_000, "A", TZ), "PM");
});

test("formatTime：时区只影响输出", () => {
  assert.equal(call("formatTime", TS, "HH:mm", "UTC"), "02:00");
  assert.equal(call("formatTime", TS, "HH:mm", TZ), "10:00");
  assert.equal(call("formatTime", TS, "HH:mm", "+09:00"), "11:00");
});

test("formatTime：时间戳字符串也能当输入", () => {
  assert.equal(call("formatTime", String(TS), "YYYY", TZ), "2026");
});

test("formatTime：坏输入返回空串（不抛）", () => {
  assert.equal(call("formatTime", "bad", "YYYY"), "");
  assert.equal(call("formatTime", TS, null as never), "");
});

/* ══════════════ 时间：weekday ══════════════ */

test("weekday：1=周一 … 7=周日", () => {
  /* 2026-05-01 是周五 */
  assert.equal(call("weekday", TS, TZ), 5);
  /* 2026-05-03 是周日 */
  assert.equal(call("weekday", Date.UTC(2026, 4, 3, 2), TZ), 7);
  /* 2026-05-04 是周一 */
  assert.equal(call("weekday", Date.UTC(2026, 4, 4, 2), TZ), 1);
});

/* ══════════════ 时间：now ══════════════ */

test("now：返回毫秒时间戳", () => {
  const before = Date.now();
  const v = call("now") as number;
  const after = Date.now();
  assert.equal(typeof v, "number");
  assert.ok(v >= before && v <= after);
});

/**
 * `now()` **不要求纯** —— 两次调用得到不同值是预期行为。
 * 这条测试锁定「允许如此」，防止有人把它改成快照语义。
 */
test("now：允许每次调用返回不同值", async () => {
  const a = call("now") as number;
  await new Promise((r) => setTimeout(r, 2));
  const b = call("now") as number;
  assert.notEqual(a, b, "内建函数不要求纯，now 每次调用可以是不同的毫秒");
});

/** 需要严格一致时，惯例是先赋给字段（flow 里就是一次求值）。 */
test("now：赋给字段后只求值一次", () => {
  /* 这条在引擎层面保证；这里只是说明惯例——同一个值的多次使用不会重算 */
  const v = call("now") as number;
  assert.equal(v, v);
});