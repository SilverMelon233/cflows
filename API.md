# cflows 对外 API 设计

> 服务无关：cflows 不知道什么是「HTTP 请求」「场景」「快照」。
> 它只认 **input 类型** 与 **output 类型**。

## 一、核心概念（去除业务命名）

| 旧（服务化命名） | 新（cflows 命名） | 为什么改 |
|---|---|---|
| `request.*` | `input.*` | 「请求」是 HTTP 概念；cflows 可以是脚本、CLI、定时任务 |
| `result.*` | `output.*` | 同上，`result` 暗示「响应体」 |
| `SceneContract` | `FlowContract` | 「场景」是业务的 |
| `inputKey`（如 `request.history`） | `inputKey`（如 `input.history`） | 仅前缀变化 |

`.flow` 里的写法：

```text
input input.history;          # 整个 input 契约挂到 input.history

if input.history.score > 60 {
    output.text = prompt 'pass';
} else {
    output.text = prompt 'fail';
}
```

## 二、声明 input / output 类型

cflows **不规定类型从哪来**（zod / JSON Schema / 手写 FieldType 都行），
只要求最终给出 `FlowContract`：

```ts
import type { FlowContract, FieldType } from "@silvermelon233/cflows-schema";

const contract: FlowContract = {
  input: {                    // 整个输入的类型
    kind: "object",
    fields: {
      history: {
        kind: "object",
        fields: {
          score: { kind: "int" },
          name: { kind: "str" },
        },
      },
    },
  },
  output: {                   // 输出字段（不包含 output. 前缀）
    text: { kind: "str" },
    blocked: { kind: "bool" },
  },
};
```

**`output` 的键名是「裸名」**（`text`），不是 `output.text` —— 引擎在内部加前缀。
这样契约与 `.flow` 的写法解耦：作者写 `output.text`，契约写 `text`。

### 从 zod 转换（方便，但不是必须）

```ts
import { z } from "zod";
import { fromJsonSchema } from "@silvermelon233/cflows-schema";

const InputSchema = z.object({
  history: z.object({ score: z.number().int(), name: z.string() }),
});
const OutputSchema = z.object({ text: z.string(), blocked: z.boolean() });

const contract: FlowContract = {
  input: fromJsonSchema(z.toJSONSchema(InputSchema, { io: "input" }))!,
  output: Object.fromEntries(
    Object.entries(OutputSchema.shape).map(([k, v]) => [
      k,
      fromJsonSchema(z.toJSONSchema(v, { io: "output" }))!,
    ]),
  ),
};
```

## 三、编译 `.flow` 源码

```ts
import { parseFlow, evalValue } from "@silvermelon233/cflows-dsl";
import { checkFlow } from "@silvermelon233/cflows-dsl";
import { lowerFlow } from "@silvermelon233/cflows-dsl";
import { toDeclared } from "@silvermelon233/cflows-engine";

// ① 解析
const parsed = parseFlow(source);
if (parsed.errors.length > 0) throw new Error(parsed.errors[0].message);

// ② 类型检查（需要契约 + inputKey）
const checked = checkFlow(parsed.file!, contract, "input.history");
if (checked.errors.length > 0) throw new Error(checked.errors[0].message);

// ③ 降到节点图
const lowered = lowerFlow(parsed.file!, { id: "my_flow", checked });
if (lowered.errors.length > 0) throw new Error(lowered.errors[0].message);

// ④ 物化成可执行节点
const declared = toDeclared(lowered.flow!, {
  contract,
  /* 模板读了哪些字段 → prompt 节点的 inputs */
  templateRefs: (tpl) => ({
    fields: templateFieldRefs(tpl),
    locals: templateLocalNames(tpl),
  }),
  /*
   * 表达式 AST → 求值闭包。**必填**（只要 flow 里有表达式赋值）。
   *
   * `ok = x isEmpty` / `n = len(xs)` 这类 lower 成 `assign.expr`，
   * 运行期要靠它求值。engine 不依赖 dsl，所以由你注入。
   */
  compileExpr: (ast) => (read) => evalValue(ast as never, {}, read),
});
```

### 三个步骤各自返回什么

没有「一站式 compiler」封装 —— 每一步都是独立纯函数，错误就地返回：

| 步骤 | 返回 | 错误形态 |
|---|---|---|
| `parseFlow(src)` | `{ file, errors }` | `ParseError[]`（`line` / `column` / `message`） |
| `checkFlow(file, contract, inputKey)` | `{ errors, types }` | `CheckError[]` + `hint` |
| `lowerFlow(file, { name, checked })` | `{ flow, errors }` | `LowerError[]` |

自己串起来只要十行（见上一节）。这样做的理由：每一步的输入输出都是
**纯数据**，调用方可以只跑其中一步（编辑器的高亮只需要 parse，CI 只需要
check + verify）。

## 四、运行

```ts
import { runDeclaredFlow } from "@silvermelon233/cflows-engine";

const outcome = await runDeclaredFlow(flow, seeds, deps);
// seeds: { "input.history": { score: 80, name: "x" } }
// deps:  { callLlm, renderPrompt, ... }  ← 宿主提供

if (outcome.isOk()) {
  outcome.value.fields["output.text"];   // 输出
}
```

**`deps` 是宿主的责任**：

| deps | cflows 做什么 | 宿主做什么 |
|---|---|---|
| `callLlm` | 传 prompt / schema | 调真实模型（ai-sdk、openai…） |
| `renderPrompt` | 不实现 | 用 `renderTemplateSource` 或自己的渲染器 |
| 存储 | 不实现 | 存 `StoredFlow`（MySQL / Redis / 文件…） |
| trace | 只定义格式 | 采集 + 上传 |

## 五、注册 function 与 helper（以及语言内置的两层）

有些东西**不需要注册**，它们属于语言本身：

| | 算子 | 内建函数 | function | helper |
|---|---|---|---|---|
| 例子 | `x > 0`、`xs elementOf ys`、`xs isEmpty` | `len(x)`、`formatTime(t, "YYYY-MM-DD")` | `kb.search(query=q)` | `${profileBasic(p)}` |
| 用在哪 | **只能**在 `if` 条件 | 值位置 / 模板 | `.flow` 语句 | 仅模板 |
| 有 z3 编码 | ✅ | ❌ | — | ❌ |
| 产生节点 | 否（进 `when`） | 否（一次求值） | 是（进 DAG） | 否 |
| 需要注册 | 否 | 否 | ✅ | ✅ |
| 可以是异步 | 否 | 否 | ✅ | 否 |

**算子 = 有 z3 编码的函数。** 没有编码的（`len` / `subsetOf`）是内建函数：
结果赋给字段后再判断，就重新变得可编码了。

### 内建函数（10 个，无需注册）

```
len  subsetOf  trim  join  oneline  last
now  parseTime  formatTime  weekday
```

时间统一用 **Unix 毫秒时间戳**：`now()` 取当前，`parseTime(s, tz)` 把
字符串转成时间戳，`formatTime(ts, fmt, tz, locale)` 按自定义模板渲染。

```text
t = now();
output.stamp = formatTime(t, "YYYY-MM-DD HH:mm:ss dddd", "Asia/Shanghai");
# → "2026-05-01 10:00:00 星期五"
```

占位符：`YYYY YY MM M DD D HH H mm m ss s dddd dd MMMM MMM A`，
其余字符原样输出（所以 `"YYYY年M月D日"` 直接可用）。

`now()` **不要求纯** —— 每次调用返回不同毫秒是预期行为。

```text
ok = subsetOf(tags, ["a","b"]);   # 内建函数，值位置
if ok { ... }                      # bool 字段，z3 能证明
```

> 内建函数**不能直接做 `if` 条件** —— 它没有 `Cond`（存储形态）的槽位。
> 这条由 `cond-encodable.ts` 单点判定，checker 阶段就报错。

### function 与 helper 的区别

| | function | helper |
|---|---|---|
| 用在哪 | `.flow` **语句**：`x = kb.search(query=q)` | **模板**：`${fmtDate(t)}` |
| 产生节点 | 是（`function` 节点，进 DAG） | 否（纯值变换，渲染时求值） |
| 可以是异步 | 是（`Promise<Result>`） | 否（同步纯函数） |
| 失败语义 | 节点失败（可重试/致命） | 无（返回兜底值） |

### 注册 function

```ts
import { defineFunction, getFunction, listFunctions, functionResolver }
  from "@silvermelon233/cflows-engine";
import { z } from "zod";
import { ok } from "neverthrow";

const search = defineFunction({
  name: "docs.search",
  label: "检索文档",
  description: "按查询串检索文档，返回前 N 条",
  inputs: { query: z.string(), limit: z.number().int().optional() },
  outputs: { hits: z.array(z.object({ id: z.string(), text: z.string() })) },
  impl: async (input) => ok({ hits: await doSearch(input) }),
});
// 模块顶层调用即注册；`search` 保留精确签名
```

**注册时会校验**：入参/出参不得含 `z.any()` / `z.unknown()`（否则类型推导失效），
重名直接抛错。

**查询全部信息**：

```ts
listFunctions();          // [{ name, label, description, inputs, outputs, impl }, ...]
getFunction("docs.search");  // 单个
functionNames();          // ["docs.search", ...]
functionResolver();       // 传给 collectFieldTypes 的解析器
```

### 注册 helper

```ts
import { defineHelper, listHelpers, getHelper, helperSignature, helperNames }
  from "@silvermelon233/cflows-helpers";
import { z } from "zod";

export const fmtDate = defineHelper("fmtDate", (v: unknown): string => {
  const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(String(v ?? ""));
  return m ? `${Number(m[2])}月${Number(m[3])}日` : "";
}, { args: [z.string()], returns: z.string() });
```

> **不要重复实现 `len`** —— 它已是语言内建函数（见上一节）。
> 在 helper 里再注册一份会造成两套语义（内建优先，helper 永远走不到）。

**注册时会校验**：返回类型必须是**具体类型**（不许 `any` / `unknown` /
union / optional）—— 它参与外层表达式的类型推导。入参可以宽（`z.unknown()`
表示「任意值都收」）。

**查询全部信息**：

```ts
listHelpers();                    // [{ name, fn, types }, ...]
getHelper("fmtDate");             // { name, fn, types }
helperSignature("fmtDate");       // "fmtDate(arg1: string) -> string"
helperNames();                    // ["fmtDate", ...]
helperTypesAll();                 // Map<string, HelperTypes>
helperMap();                      // { name: fn } —— 交给模板渲染器
```

### 为什么两套而不是一套

function 是**图上的节点**（有依赖、有耗时、可能失败、进 trace）；
helper 是**表达式里的纯函数**（无依赖、瞬时、不进 trace）。
混成一套会让「这个调用要不要等」变得含糊。

## 六、发布期校验

```ts
import { verifyStoredFlowForPublish } from "@silvermelon233/cflows-engine";
import { templateHelperCalls } from "@silvermelon233/cflows-dsl";
import { BUILTIN_FN_NAMES } from "@silvermelon233/cflows-schema";
import { helperNames } from "@silvermelon233/cflows-helpers";

const r = await verifyStoredFlowForPublish(flow, {
  contract,

  /* 物化需要（见第三节） */
  templateRefs: (tpl) => ({
    fields: templateFieldRefs(tpl),
    locals: templateLocalNames(tpl),
  }),
  /* 表达式赋值需要：AST → 求值闭包 */
  compileExpr: (ast) => (read) => evalValue(ast as never, {}, read),

  /*
   * 模板 helper 检查（可选，但强烈建议）。
   *
   * 引擎负责**判定**「名字未注册」，能力由你注入 —— engine 不依赖 dsl，
   * 所以「模板里调了哪些 helper」必须由你解析。
   */
  availableHelpers: [...helperNames(), ...BUILTIN_FN_NAMES],
  templateHelpers: (tpl) => templateHelperCalls(tpl).map((c) => c.helper),
});

if (r.isErr()) throw new Error(r.error.reason);
// 内含：模板 helper 引用 + 结构检查 + 类型 + z3 覆盖/互斥/可达性证明
```

### 一个完整可运行的例子

```ts
import { parseFlow, checkFlow, lowerFlow, evalValue,
         templateFieldRefs, templateLocalNames, templateHelperCalls }
  from "@silvermelon233/cflows-dsl";
import { toDeclared, verifyStoredFlowForPublish } from "@silvermelon233/cflows-engine";
import { BUILTIN_FN_NAMES, type FlowContract } from "@silvermelon233/cflows-schema";

const contract: FlowContract = {
  input: { kind: "object", fields: { score: { kind: "int" }, name: { kind: "str" } } },
  output: { label: { kind: "str" }, doubled: { kind: "int" } },
};

const src = `
doubled = input.score * 2;          # 表达式赋值 → assign.expr
if doubled > 10 {                    # 条件：字段比较，可进 z3
    output.label = prompt \`high \${input.name}\`;
} else {
    output.label = prompt \`low\`;
}
`;

const parsed = parseFlow(src);
const checked = checkFlow(parsed.file!, contract, "input");
const lowered = lowerFlow(parsed.file!, { name: "demo", checked });

const ctx = {
  contract,
  templateRefs: (tpl: string) => ({
    fields: templateFieldRefs(tpl),
    locals: templateLocalNames(tpl),
  }),
  compileExpr: (ast: unknown) => (read: (f: string) => unknown) =>
    evalValue(ast as never, {}, read),
};

const declared = toDeclared(lowered.flow!, ctx);
const verified = await verifyStoredFlowForPublish(lowered.flow!, {
  ...ctx,
  availableHelpers: [...BUILTIN_FN_NAMES],
  templateHelpers: (tpl) => templateHelperCalls(tpl).map((c) => c.helper),
});
// 两者都应成功
```

> **注意**：`doubled` 这类**中间字段**的类型来自某个生产者（这里是表达式赋值
> 本身 —— `input.score * 2` 推出 int）。契约只声明 `output.*` 与 `input`。

### 为什么要注入而不是内置

engine 的依赖图是 `dsl → engine`（`lower` 的产物是 engine 的类型）。
如果 engine 反过来依赖 dsl，就成环了。所以凡是**需要语法解析**的能力，
一律由调用方注入：

| 注入点 | 用途 | 来自 |
|---|---|---|
| `templateRefs` | 模板读了哪些字段（prompt 节点的 inputs） | `cflows-dsl` |
| `compileExpr` | 表达式 AST → 求值闭包（`assign.expr`） | `cflows-dsl` 的 `evalValue` |
| `resolveFunction` | 函数声明（推导 function 节点输出类型） | 宿主注册表 |
| `availableHelpers` / `templateHelpers` | 模板 helper 引用检查 | 宿主 + `cflows-dsl` |

z3 是**必需依赖**，模块加载时 eager 初始化。加载失败抛 `Z3UnavailableError`
（明确是环境问题，不是 flow 定义问题）。

## 七、完整的 hello world

```ts
import { z } from "zod";
import { fromJsonSchema, type FlowContract } from "@silvermelon233/cflows-schema";
import { parseFlow, checkFlow, lowerFlow, evalValue, renderTemplateSource,
         templateFieldRefs, templateLocalNames } from "@silvermelon233/cflows-dsl";
import { runDeclaredFlow, verifyStoredFlowForPublish } from "@silvermelon233/cflows-engine";

const contract: FlowContract = {
  input: fromJsonSchema(
    z.toJSONSchema(z.object({ name: z.string() }), { io: "input" }),
  )!,
  output: { greeting: { kind: "str" } },
};

const source = `
input input;
output.greeting = prompt 'Hello, \${input.name}!';
`;

// 编译（parse → check → lower → toDeclared，见第三节）
const parsed = parseFlow(source);
const checked = checkFlow(parsed.file!, contract, "input");
const lowered = lowerFlow(parsed.file!, { name: "hello", checked });
const flow = toDeclared(lowered.flow!, {
  contract,
  templateRefs: (tpl) => ({
    fields: templateFieldRefs(tpl),
    locals: templateLocalNames(tpl),
  }),
  compileExpr: (ast) => (read) => evalValue(ast as never, {}, read),
})._unsafeUnwrap();

// 发布前校验（含 z3）
const verified = await verifyStoredFlowForPublish(lowered.flow!, {
  contract,
  templateRefs: (tpl) => ({
    fields: templateFieldRefs(tpl),
    locals: templateLocalNames(tpl),
  }),
  compileExpr: (ast) => (read) => evalValue(ast as never, {}, read),
});
if (verified.isErr()) throw new Error(verified.error.reason);

// 运行
const out = await runDeclaredFlow(flow, { input: { name: "world" } }, {
  callLlm: async () => { throw new Error("本例子不用 LLM"); },
  renderPrompt: (node, input) =>
    renderTemplateSource(node.template, (p) => (input as never)[p]),
});
console.log(out._unsafeUnwrap().fields["output.greeting"]);  // "Hello, world!"
```

## 八、重命名清单（迁移用）

| 位置 | 旧 | 新 |
|---|---|---|
| `.flow` 语法 | `request.x` | `input.x` |
| `.flow` 语法 | `result.x` | `output.x` |
| 引擎常量 | `RESPONSE_PREFIX = "result."` | `OUTPUT_PREFIX = "output."` |
| 内部重定向 | `out.x` | `__out.x`（避免与用户字段撞名） |
| 类型 | `SceneContract` | `FlowContract` |
| checker 默认 inputKey | `"request.history"` | `"input"` |

> **内部字段 `__out.` 用双下划线**：它是引擎的实现细节，用户不该写它，
> 也不该有用户字段叫这个名字。
