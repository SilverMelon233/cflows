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
import { parseFlow } from "@silvermelon233/cflows-dsl";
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
  templateRefs: (tpl) => ({
    fields: templateFieldRefs(tpl),
    locals: templateLocalNames(tpl),
  }),
});
```

### 有状态的编译上下文（可选，更省事）

```ts
import { createCompiler } from "@silvermelon233/cflows-dsl";

const compiler = createCompiler({ contract, inputKey: "input.history" });

const result = compiler.compile(source);
if (result.isErr()) {
  // 结构化错误：阶段（parse/check/lower）+ 行列 + 提示
  for (const d of result.error.diagnostics) {
    console.error(`${d.stage} ${d.line}:${d.column} ${d.message}`);
  }
}
const flow = result.value;   // DeclaredFlow，可直接 run
```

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

## 五、注册 function 与 helper

两套注册表，职责不同：

| | function | helper |
|---|---|---|
| 用在哪 | `.flow` **语句**：`x = kb.search(query=q)` | **模板**：`${len(x)}` |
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

export const len = defineHelper("len", (v: unknown): number => {
  if (Array.isArray(v)) return v.length;
  if (typeof v === "string") return v.length;
  if (v && typeof v === "object") return Object.keys(v).length;
  return 0;
}, { args: [z.unknown()], returns: z.number() });
```

**注册时会校验**：返回类型必须是**具体类型**（不许 `any` / `unknown` /
union / optional）—— 它参与外层表达式的类型推导。入参可以宽（`z.unknown()`
表示「任意值都收」）。

**查询全部信息**：

```ts
listHelpers();                    // [{ name, fn, types }, ...]
getHelper("len");                 // { name, fn, types }
helperSignature("len");           // "len(arg1: unknown) -> number"
helperNames();                    // ["len", ...]
helperTypesAll();                 // Map<string, HelperTypes>
helperMap();                      // { name: fn } —— 交给模板渲染器
```

### 为什么两套而不是一套

function 是**图上的节点**（有依赖、有耗时、可能失败、进 trace）；
helper 是**表达式里的纯函数**（无依赖、瞬时、不进 trace）。
混成一套会让「这个调用要不要等」变得含糊。

## 六、发布期校验

```ts
import { verifyForPublish } from "@silvermelon233/cflows-engine";

const r = await verifyForPublish(flow, contract);
if (r.isErr()) throw new Error(r.error);
// 内含：结构检查 + 模板 helper 校验 + z3 覆盖/互斥/可达性证明
```

z3 是**必需依赖**，模块加载时 eager 初始化。加载失败抛 `Z3UnavailableError`
（明确是环境问题，不是 flow 定义问题）。

## 七、完整的 hello world

```ts
import { z } from "zod";
import { fromJsonSchema, type FlowContract } from "@silvermelon233/cflows-schema";
import { createCompiler, renderTemplateSource } from "@silvermelon233/cflows-dsl";
import { runDeclaredFlow, verifyForPublish } from "@silvermelon233/cflows-engine";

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

// 编译
const compiled = createCompiler({ contract, inputKey: "input" }).compile(source);
if (compiled.isErr()) throw new Error(compiled.error.diagnostics[0].message);
const flow = compiled.value;

// 发布前校验（含 z3）
const verified = await verifyForPublish(flow, contract);
if (verified.isErr()) throw new Error(verified.error);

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
