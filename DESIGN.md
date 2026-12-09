# cflows — 设计与拆包方案

> 版本：1.0 · 状态：5 个包全部发布（0.0.27）

## 一、定位

cflows 是一个**纯执行与编译引擎**：

- 输入：一份 flow 定义（节点图 + 条件 + 模板）
- 输出：可执行的调度器 / 编译期诊断 / 发布期形式化证明

**明确的边界**（重要）：

| 属于 cflows | **不属于** cflows（调用方实现） |
|---|---|
| 类型系统与推断（unification + 不动点） | 数据库 / Redis 存储 |
| 编译期检查（类型冲突、依赖成环、缺 when） | HTTP 服务（Hono / OpenAPI 挂载） |
| 运行期调度（DAG、并行、write-once） | LLM SDK 集成（ai-sdk / openai） |
| 模板语言（`${...}` / 块标签 / 空白规则） | 业务场景与契约（订单、学情…） |
| 发布期证明（z3：互斥 / 穷尽 / 可达） | 鉴权、限流、trace 上传 |
| trace **格式定义** | trace **采集与存储** |

**零业务知识**：cflows 不知道「家长」「讲次」「订单」是什么。

**与 en 框架无关**：不依赖 en、不依赖 Redis/MySQL、不依赖 `@hono/zod-openapi`。

## 二、四个子包

```
@silvermelon233/cflows-schema    类型系统
@silvermelon233/cflows-engine    编译 + 运行时
@silvermelon233/cflows-dsl       .flow 语言 + 模板
@silvermelon233/cflows-traces    trace 格式
```

> **scope 说明**：GitHub Packages (GHCR) 要求 scope == GitHub 账号/组织名，
> 所以是 `@silvermelon233/*` 而不是 `@cflows/*`。若要 `@cflows/*`，
> 需先在 GitHub 建一个叫 `cflows` 的组织。

### 依赖图（严格单向，无环）

```
traces      （零依赖）

schema      → zod

engine      → schema, neverthrow, zod
              optional: z3-solver（仅发布期证明）

dsl         → schema, engine, zod, chevrotain
```

**为什么 dsl 依赖 engine（而不是反过来）**：
`lower()` 的产物是 `StoredNode`（engine 的类型），`checker()` 要用
`TypeEnv`（schema）。engine 完全不需要知道 `.flow` 语法 —— 它消费的是
已经 lower 好的节点图。

### 各包内容

#### `cflows-schema`（约 1800 行）

| 模块 | 内容 |
|---|---|
| `field-type` | `FieldType` 联合类型（str/int/float/bool/enum/array/object + nullish）、zod schema、JSON Schema 双向转换、`normalizeMissing` |
| `field-types` | 表操作：`typeAtPath`、`resolveInTable`、`sameShape`、`canonicalField`、`fieldKindName` |
| `field-path` | 路径解析：最长前缀匹配、`arr[0]` 归一、`drillValue` |
| `cond` | **算子**（`eq/ne/gt/gte/lt/lte/elementOf/isEmpty`）的定义 + 运行期求值 |
| `builtin-fns` | **内建函数** 10 个（见下节）：值位置可用，无 z3 编码 |
| `cond-check` | 条件语义检查（算子 × 字段类型） |
| `type-env` | `TypeEnv`：unification、union-find 路径压缩、不动点迭代 |
| `node-kind` | 节点种类常量 |
| `store-types` | `StoredFlow` / `StoredNode` 的**纯类型与 zod schema**（不含存储实现） |

#### `cflows-engine`（约 4500 行）

| 模块 | 内容 |
|---|---|
| `compile` | `compileFlow`：建依赖图、校验类型一致、缺 when、成环 |
| `materialize` | `StoredNode` → 可执行 `AnyNode`（含模板输入推导） |
| `nodes` | 七类节点的执行实现（request/function/prompt/llm/output/assign/fail） |
| `dispatch` | DAG 调度：依赖满足即启动、并行、write-once、条件跳过 |
| `world` | 运行期字段存储（预占语义） |
| `define` | `DeclaredFlow` 与 `runDeclaredFlow` |
| `coverage` | 发布期 z3 证明（互斥 / 穷尽 / 可达性） |
| `fn-registry` / `fn` | 函数注册表（外部注入具体函数，引擎不含业务函数） |
| `json-schema` | zod ↔ JSON Schema 辅助 |
| `block-assign` / `canonical` / `expr` / `to-stored` / `type-doc` | 辅助 |

#### `cflows-dsl`（约 6300 行）

| 模块 | 内容 |
|---|---|
| `lexer` | token 化（chevrotain），注释 `#` |
| `parser` | `.flow` 语法（chevrotain EmbeddedActionsParser） |
| `ast` | 语句 / 表达式 / 类型表达式 |
| `checker` | 两遍 + 不动点的类型检查 |
| `lower` | `.flow` → `StoredFlow`（含 `result.*` → output 节点） |
| `template-ast` | 模板语法树（块标签独立成段） |
| `template-ws` | Handlebars standalone 空白规则（照搬语义） |
| `template-render` | 渲染 + 类型检查 + 宏展开 |
| `template-refs` | 静态提取字段引用 / helper 调用 |
| `eval` | 运行期表达式求值 |

#### `cflows-traces`（约 400 行）✅ 已完成并发布

| 模块 | 内容 |
|---|---|
| `trace` | `Trace` / `NodeTrace` / `NodeDetail` / `TraceEvent` + 序列化 |
| `llm` | `LlmPolicy` / `LlmAttempt` / `RetryAction`（纯类型） |

## 二·四、代码风格约定

本仓库刻意保持的几条一致性规则（不是随手写法，改动时请遵守）：

### 类 vs 纯函数：有状态用类，无状态用函数 + Result

| 用 `class`（**可变状态**跨多步） | 用纯函数 / `Result`（无状态） |
|---|---|
| `Checker`（累加错误 + 遍历状态） | `typeOfAst`、`emitFlow`、`parseFlow` |
| `Lowerer`（同） | `checkCondExpr`、`diffFlows` |
| `TypeEnv`（合一绑定表） | schema 的 `unify`/`sameShape`/`toZod` |
| `World`（运行期字段存储） | `materialize` 的纯变换 |
| `CodecFactory`（z3 codec 缓存） | |
| `FlowParser`（chevrotain 强制） | |

判据：**要不要在多次方法调用之间保持并演进一份状态**。要 → 类；不要 → 纯函数。
`applyOp`/`patch`/`flow-diff` 这类「输入 → 新输出」的一律纯函数 + `Result`。

### 错误形态

- **面向用户**的编译/检查错误 → `Diagnostic`（带 line/column，可 i18n）。
- **入口函数**统一返回 `neverthrow` 的 `Result<T, Failure>`；`Failure` 分
  `fatal`（建不出结果）与 `recoverable`（有诊断但带 `partial`，上游可 repair）。
- **底层纯工具**的内部错误（emit/stmtIO/getFunction…）→ `Result<T, InvariantError>`
  （`InvariantError` 是 string 别名，只作内部兜底，不直接展示给用户）。
- **注册期程序员错误**（重名、非法注册）→ 直接 `throw`，进程不该带着继续跑。

### 导出

- 叶模块（单一职责、无同名冲突）用 `export *`；
- 对外契约（`parseFlow`/`compileFlow`/`PatchOp`…）用具名导出；
- **绝不 `export *` 依赖包**（会把对方符号凭空并入本包 API —— 曾有过
  `export * from "schema"` 的泄漏，已收敛）。

### 类型

- 存储/契约用 `FieldType`（纯、可序列化、无类型变量）；
- 推导期用 `DerivedType`（递归，容器里可含 `TypeVar`）；二者由
  `narrowDerived` / `TypeEnv.finalize` 桥接。
- 尽量无 `as`；真无法避免的边界（chevrotain/z3/zod 内部/泛型逆变）集中 +
  注释说明来源。

## 二·五、表达式与条件的四层模型

这是整个语言的核心抽象，**理解它才能理解为什么某些写法在某个位置可用**。

有四个名字很像、职责完全不同的东西：

| 名称 | 是什么 | 出现在哪 | 能进 z3 |
|---|---|---|---|
| `Expr` | **通用表达式**（值、比较、逻辑、集合、调用全在一起） | 任何值位置、模板 | — |
| `CondExpr` | `Expr` 里能当 `if` 条件的那部分（布尔子集**别名**） | 仅 `IfStmt.cond` | — |
| `Cond` | **存储形态**：`{field, op, value/values/otherField}` | `StoredFlow` 节点的 `when` | ✅ |
| helper | 模板层的纯函数 | 仅 `${...}` | ❌ |

### 为什么 `Cond` 必须存在（不能直接用 `Expr`）

`Cond` 是**持久化形态** —— 它进数据库、进快照、进 z3 编码器。z3 证明依赖这个
扁平结构来枚举字面量、建字段 domain：

```ts
{ field: "score", op: "gt", value: 60 }     // 能编码
```

如果 `when` 直接存 `Expr` 树，等于重写整个证明器（要支持任意表达式的 SMT 编码）。
所以边界划在：**语法层统一为 `Expr`，存储层收敛为 `Cond`**。

### 三层「可用的函数」

| 层 | 例子 | 位置 | 有 z3 编码 | 走注册表 |
|---|---|---|---|---|
| 算子 | `x > 0`、`xs elementOf ys`、`xs isEmpty` | `if` 条件 | ✅ | 否（语言内置） |
| 内建函数 | `len(x)`、`subsetOf(xs, ys)` | 值位置 / 模板 | ❌ | 否（语言内置） |
| helper | `fmtDateTime(t)`、`profileBasic(p)` | 仅模板 `${...}` | ❌ | ✅ 宿主注册 |

**一句话**：算子 = 有 z3 编码的函数。没有编码的（`len`、`subsetOf`）降级成内建函数，
结果赋给字段后再判断：

```text
ok = subsetOf(tags, ["a","b"]);   # 值位置，能赋值
if ok { ... }                      # ok 是 bool 字段，z3 完全可编码
```

### `subsetOf` 为什么从算子降级

它原本是算子，但 `encode: () => null` —— 字面量形态根本无法编码。用它做条件会让
覆盖证明失效（误报 not-exhaustive）。降级后语义更清晰且**能进证明**。

### 内建函数清单

| 函数 | 签名 | 说明 |
|---|---|---|
| `len` | `len(v) → int` | array / str / object 的长度 |
| `subsetOf` | `subsetOf(xs, ys) → bool` | 子集判断（原算子降级） |
| `trim` | `trim(v) → str` | 去首尾空白 |
| `join` | `join(list, sep?) → str` | 拼接，跳过空元素 |
| `oneline` | `oneline(v) → str` | 多行压一行（直接相连） |
| `last` | `last(list) → T?` | 末元素，**返回类型跟着实参走** |
| `now` | `now() → int` | 当前 Unix 毫秒时间戳 |
| `parseTime` | `parseTime(v, tz?) → int` | 日期字符串 → 毫秒 |
| `formatTime` | `formatTime(ts, fmt, tz?, locale?) → str` | 自定义模板格式化 |
| `weekday` | `weekday(ts, tz?, locale?) → int` | 1=周一 … 7=周日 |

**时间统一用 Unix 毫秒时间戳**，时区只在 `formatTime` / `weekday` 里介入 ——
同一个时间戳可以按不同时区各渲染一次，返回字符串会把时区固化死。

`formatTime` 的占位符：

```
YYYY YY  MM M  DD D  HH H  mm m  ss s  dddd dd  MMMM MMM  A
```

其余字符原样输出，所以 `"YYYY年M月D日 dddd"` 直接可用。长占位符优先
（`dddd` 先于 `dd`、`MMMM` 先于 `MM`），实现用**单次扫描**而不是
`split/join` —— 后者会把 `May` 里的 `M` 再替换一次（实际踩过）。

### 内建函数**不要求纯**

`now()` 每次返回不同值是**预期行为**，同一次 dispatch 内多处调用得到
毫秒级差异也没关系。需要严格一致时把 `now()` 先赋给字段：

```text
t = now();
if t >= start && t <= end { ... }
```

唯一约束是**不抛异常** —— 坏输入给兜底值（`""` / `0` / `null`）。
内建函数在模板渲染里被大量直接调用，抛异常会把 flow 断在无法预期的位置。

### `len` 为什么是内建函数而不是算子

array 在 z3 里是 **set codec**（一组成员布尔），**没有「长度」概念**，无法编码。
所以 `len` 只能在值位置用；条件里判空要写 `xs isEmpty`（有编码）或
`n = len(xs); if n > 0`（赋值后比较）。

### 模板条件 = 通用表达式

模板 `${if ...}` 是**立即求值**的（`evalValue`），不经过 `Cond`、不进 z3。
所以它的限制只来自「表达式语法」：

```text
${if a + b > 5}          ✅ 算术（重构前解析失败）
${if xs isEmpty}         ✅ 一元算子（重构前解析失败）
${if len(xs) > 0}        ✅ 函数调用
```

而 flow 的 `if` 必须能落进 `Cond`：

```text
if a + b > 5 { }         ❌ 算术结果没有 Cond 槽位
if len(xs) > 0 { }       ❌ 同上
if xs isEmpty { }        ✅ 有算子编码
```

这条规则由 `dsl/cond-encodable.ts` **单点判定**，checker 与 lower 共用，
所以报错时机在检查阶段（而不是 lower 阶段）。

### 条件语义检查：绝不允许跳过

`dsl/cond-semantics.ts` 的 `checkCondExpr(Expr, ctx)` 是**唯一**入口，
flow 的 `if` 与模板的 `${if ...}` 都调它。

早先模板走的是另一条路：

```text
Expr ──condAstToStaticCond──▶ Cond ──checkCond──▶ 问题
           ↑ 转换失败 → return []
```

`Cond` 只能装「字段 + 算子 + 字面量」。凡是装不下的条件
（`len(x) > 0`、`a + b > 5`、`f(t) == "x"`）**整条检查被跳过** ——
有序比较只认数值、可空守卫、enum 取值域，一条都不查。那条路径已删除。

现在直接对 `Expr` 检查，递归到每个叶子，**没有任何跳过分支**。

「推不出类型」与「语义非法」是两件事，不能混为一谈：

| 情况 | 处理 |
|---|---|
| 类型推不出 | 这一项交给类型检查报，语义模块不凭空报错 |
| 类型推得出 | 语义规则**必须**执行 |
| 结构非法（`a+b` 当条件）| 与类型无关，**必须**报 |

`typeOf` 返回 null **绝不**能作为「跳过全部规则」的理由 ——
只有「这一条规则没有输入可判」时才跳过这一项。

### 全局名空间：所有名字共用一张表

这个名字体系里同时存在五类名字，它们**共用一个名空间**：

| 类别 | 例子 | 谁能用 |
|---|---|---|
| 内建函数 | `len` / `subsetOf` | flow + 模板 |
| 宿主 function | `kb.search` | 仅 flow 语句 |
| 宿主 helper | `fmtDate` | 仅模板 |
| 模板块关键字 | `if` / `for` / `else` / `endif` / `endfor` | 仅模板 |
| 用户字段 / 变量 | `planning` / `ok` | 仅 flow |

**任意两类之间不许重名。** 早先它们分布在四个互不通信的注册表里，
重名完全没人管，后果都是同一种：

```text
defineFunction("len", …)    检查期和运行期都先查内建 → 注册的永远不跑
defineHelper("len", …)      同上
defineHelper("if", …)       模板解析器先当块标签消费 → 永远不跑
len = 1;                    `len(x)` 是字段还是函数？语义含糊
```

「注册了但永远不生效」不报错、不崩，只是行为悄悄变成另一套 ——
这是最难排查的一类 bug。所以一律**在注册期/检查期直接拒**：

```ts
claimOrThrow(name, owner)   // 注册表用：冲突就 throw
claimName(name, owner)      // 编译期用：返回冲突，由调用方收集成诊断
```

名字形态也校验：`function` 允许 `kb.search` 点分；helper / 变量 / 关键字
必须是裸标识符（模板把 `.` 当路径分隔符，`defineHelper("a.b")` 永远不可达）。

字段只校验**根段**：`planning.type` 占的是 `planning`，`.type` 只是结构。

## 二·六、类型必须唯一确定

语言的硬要求：**每个字段/表达式的类型都必须被推出且唯一确定**。
没有「类型不明但先放行」这回事。

### 空容器：待定 ≠ 推不出

`x = []` 的元素类型待定，这是**合法的中间状态**：

```text
if c { x = []; } else { x = [1,2,3]; }   →  x : array<int>   ✅
x = [];                                   →  元素类型无人指定   ❌
```

实现上 `[]` → `array<?n>`（类型变量），由不动点迭代求解：

| 写法 | 结果 |
|---|---|
| 另一分支给了 `[1,2,3]` | ✅ `array<int>` |
| `[] ++ [1,2,3]` | ✅ 从右侧解出 |
| 赋给契约字段 | ✅ 从期望类型取 |
| 只写 `x = []` | ❌ 「字段 x 的类型无法确定：元素类型未定」 |

**顺序无关** —— `x = []; x = [1,2,3];` 与反过来都合法。

### 两个曾经的真实缺陷

**① `declare` 用 `sameShape` 判冲突**

`sameShape` 不认识类型变量（switch 里没有 `typevar` 分支），返回
`undefined`。于是 `array<?1>` 与 `array<int>` 被判成冲突，且结果
依赖语句顺序。改为用 `unify` —— 那才是类型推导的核心。

**② 「收敛后仍含未绑定变量要报错」从未实现**

只写在 `TypeEnv` 的注释里（「由调用方 materialize 报」）。实际没人报，
于是 `x = []` 单独出现静默通过，类型停在 `array<?1>`。

现在 `TypeEnv.unresolvedFields()` 在收敛后扫一遍，有残留就报。

### 对象字面量：不允许动态字典

语言是**纯静态**的 —— 对象的字段集必须在编译期完全确定，没有「任意键」。

| 写法 | 结果 |
|---|---|
| `x = {a: 1, b: "s"}` | ✅ |
| `x = {a: 1}` 然后 `x.b` | ❌ 字段不存在 |
| `x = {}` | ❌ 字段集为空 |
| `x = {a: []}` | ❌ 字段值待定 |
| `x = {a: [1]}` | ✅ |
| 两分支 `{}` / `{a:1}` | ❌ 字段集不同（真冲突） |

`{}` 与空数组的处理**不同**：空数组有「由另一分支/拼接补全元素类型」这条
合法路径；空对象没有 —— 字段集不同就是不同类型。这是刻意的：允许补全
字段等于允许动态字典。

契约层也早已禁止：`additionalProperties`（`z.record`）在 `fromJsonSchema`
里直接返回 null，「map kind」整个删掉了。

**③ 顺带：`sameShape` 返回 `undefined` 导致不动点不收敛**

`!sameShape(...)` 恒为 true → 每轮都置 changed → 32 轮后报「未收敛」。
改为比较序列化后的字符串。

### 空 prompt 必须拦在引擎里

模板渲染出空串时，若照直发给模型，模型只能靠 system prompt 里的示例去猜 ——
输出「格式对、内容错」，**不报错、不崩、判定全错**。

实测踩过：`storedToDeclared` 漏传 `templateRefs` → prompt 节点推导不出 inputs
（`inputs: []`）→ `${input.query}` 全取不到 → user prompt 只有 1 个字符。
同一份数据 3 次跑出 3 种判定，排查时先误判成「模型不稳定」。

所以 `runLlm` 在调用模型前检查 `user.trim().length === 0`，为空则 **fatal**
（定义错误，重跑不会变好）。

这个检查在接入后的第一次全量验证里就抓出了两个宿主脚本的同类问题 ——
它们以前静默跑出错误结果，现在直接报错。

### 多文件 flow：`use` 预处理器

`reply_planned.flow` 有 5412 行，其中 **97% 是 prompt 正文**。真正的流程逻辑
只有几十行，被埋在几千行提示词里。

`use` 让正文拆到独立文件，**编译期**合并成等价单文件：

```text
scene_message_gen.flow          流程逻辑（122 行）
prompts/planning_system.md      规划提示词（247 行）
prompts/feedback_system.md      生成提示词（175 行）
```

```text
use "prompts/planning_system.md" as planningSystem
# 等价于 prompt.planningSystem = prompt '''<文件内容>''';
# 调用方写 system=prompt.planningSystem
```

**关键：存储层完全不变。** 合并发生在编译期，`StoredFlow` 仍然自包含
全部 prompt 正文 —— 所以：

- 发布快照天然冻结（改模板文件不影响已发布版本）
- engine 不需要额外读文件（不引入「引擎依赖存储」）
- 没有 `use` 的源码原样返回（现有 flow 不受影响）

**行号映射**：合并后行号会错位，`expandUse` 返回 `origins`，
`originOf(origins, mergedLine)` 把报错指回原文件。

**首行紧跟引号**：写成 `'''` 后接换行会多一个换行符，渲染结果与原文件
差 2 个字符（实测踩过）。

### 为什么是「编译期展开」而不是「运行期读文件」

`prompt` 正文在编译期要做三件依赖**正文内容**的事：

1. 模板语法解析（`${if}` / `${for}` 配平）
2. 字段引用推导（`templateFieldRefs` → prompt 节点的 inputs）
3. helper 引用检查（模板用了哪些 helper、参数类型对不对）

所以必须在编译前把文件内容拼进来。

### AST 是编辑层：`StoredFlow` / `.flow` 源码的三方关系

```text
.flow 源码  ⇄  AST（FlowFile）  ──lower──▶  StoredFlow
                    │                          │
              保留 if/else 结构            运行时 + z3 证明
              保留注释位置以外的一切
```

**三层各有明确职责，不可混用：**

| 形态 | 用途 | 能不能改 |
|---|---|---|
| `FlowFile`（AST） | **编辑真相**：前端读它渲染图、改它 | ✅ 结构化编辑 |
| `.flow` 源码 | 人读的表示（含生成的注释） | ✅ 文本编辑 |
| `StoredFlow` | 运行时 + z3 证明 | ❌ 编译产物，只读 |

### 为什么 `StoredFlow` 不能当编辑层

它把 `if` 拆成每个节点的 `when`，`else` 变成「前 N 个条件的否定」：

```json
{ "when": { "not": { "any": [cond1, cond2] } } }
```

从它反推源码只有两条路，都不好：

- 靠模式匹配猜「哪些节点属于同一个 if 链」→ 猜错就生成**语义不等价**的源码
- 每个 `when` 生成一个独立 `if` 块 → 语义对，但图上永远无法表达「这是一个分支链」

而 AST 的 `IfStmt.branches` **本来就是分支结构**（`cond` 为 undefined 就是 else）。

### `emitFlow`：AST → 源码

```ts
const src = emitFlow(ast);   // 可直接 parseFlow
```

固定输出模式，不做任何结构推断：

- `if` / `else if` / `else` 逐分支还原（`} else {` 同行）
- **不生成注释**（默认关闭）—— 机器生成的 `# output.text ← 表达式` 是噪音：
  每行一句反而更乱，还会随生成器改动让 diff 变脏。需要时显式
  `emitFlow(ast, { comments: true })`
- 优先级驱动括号：`(a + 1) * 2` 的括号保留
- `enum` 类型生成 `enum("a","b")`（**不是** `"a" | "b"`）
- 可空容器生成 `[str]?`（漏 `?` 会改变类型语义）
- `returns={...}` 按**类型语法**处理，不是值表达式

### 往返保证（已固化为测试）

```text
src → parse → AST → emit → src' → parse → check → lower → F'
                    └──────── lower ────────────────────────▶ F
要求 F ≈ F'（除 pos）
```

**5 份真实 flow 全部通过**，含 128KB 的 `reply_planned`：

```text
scene_message_gen    StoredFlow ✅ 等价
scene_message_plan   StoredFlow ✅ 等价
reply_planned        StoredFlow ✅ 等价   (128213 字)
echo                 StoredFlow ✅ 等价
test_parallel        StoredFlow ✅ 等价
```

比较时排除 `pos` —— 生成后源码重排，行列必然不同；其余一切逐字相同。

## 三、测试场景设计（零业务）

**原则**：测试数据只用中性词（`user` / `order` / `doc` / `score`），
不出现任何本项目的业务词汇。

### `cflows-schema`

| 场景 | 断言 |
|---|---|
| FieldType ↔ JSON Schema 往返 | 每种 kind（含 nullish、enum、嵌套）都能双向往返 |
| `unify` 标量 | `int × int → int`；`str × int → 失败` |
| `unify` 容器 | `array<int> × array<int>` 通过；元素不同失败 |
| `unify` object | 字段集合必须相同；少字段失败 |
| `unify` enum | 取值集合相同才通过 |
| 可空性是 join | `str × str? → str?`（不报错） |
| `TypeEnv` 链式绑定 | `α := β; β := int` → `α` 解出 int |
| `TypeEnv` 不动点 | 后定义的类型也能推出；链式依赖多轮收敛 |
| 路径解析 | `a.b` 最长前缀；`arr[0].x` 归一；穿过 array 强制可空 |
| 条件求值 | 8 个算子的真值表（含 null 语义） |

### `cflows-engine`

| 场景 | 断言 |
|---|---|
| 编译：类型冲突 | 同字段两个生产者类型不同 → 报错 |
| 编译：缺 when | 多生产者未写 when → 报错 |
| 编译：成环 | 循环依赖 → 报错 |
| 调度：依赖顺序 | 生产者先于消费者启动 |
| 调度：并行 | 无依赖节点同时启动 |
| 调度：条件跳过 | when 不成立 → skipped，下游不受影响 |
| write-once | 两个节点同时写同字段 → 冲突错误 |
| 输出校验 | 缺非空字段 → bad-output |
| **z3 互斥** | 两个 when 有交集 → 报冲突并给出反例 |
| **z3 穷尽** | when 不覆盖全部取值 → 报缺口 |
| **z3 可达** | 响应字段无生产者 → 报不可达 |
| **z3 不可编码** | 无编码算子 → 互斥取 over、覆盖取 under（防假通过） |
| z3 未安装 | 发布校验给出可操作错误；运行期不受影响 |
| **isEmpty 运行期** | 空数组/空串 → true；非空 → false（曾恒 false） |
| **isEmpty z3** | 与 elementOf 互斥；与自身否定穷尽；与 elementOf 不穷尽 |
| **模板 helper 引用** | 未注册 → 拒绝发布；未注入能力 → 跳过 |

### `cflows-dsl`

| 场景 | 断言 |
|---|---|
| lexer | token 优先级（`>=` 先于 `>`）、注释 `#`、`//` 是整除 |
| parser：块标签 | `${if}/${else if}/${else}/${endif}` 独立成段；嵌套 |
| parser：运算符 | 算术 `+ - * / ** // %`、拼接 `<> ++`、索引/切片优先级 |
| checker：字面量 | `x = 1` → int；`x = "s"` → str |
| checker：冲突 | `x = 1; x = "s"` → 报冲突 |
| checker：顺序无关 | `y = x; x = 1` → 都推出 int |
| checker：宏展开 | 宏体内字段笔误在调用点报错 |
| lower：if 链 | `if / else if / else` → 互斥 when |
| lower：响应字段 | `result.x = …` → 重定向 `out.x` + 生成 output 节点 |
| 模板：空白规则 | 10 组用例与 Handlebars standalone 逐字符一致 |
| 模板：原生运算符 | `==` / `&&` / `!` 与引擎 cond 同语义 |
| 模板：固化基准 | 25 个用例渲染输出逐字符比对 |
| **条件模型：模板通用表达式** | `${if a + b > 5}` / `${if xs isEmpty}` 可用（重构前解析失败） |
| **条件模型：flow if 需可编码** | `if len(xs) > 0` / `if subsetOf(...)` 被拒 |
| **条件模型：布尔可赋值** | `ok = xs isEmpty` → `assign` + `expr` |
| **逻辑操作数是任意表达式** | `a.x && a.y` 不短路成 false |
| **函数调用禁止投影** | `a = f(x).b` 报错，`a = f(x); b = a.b` 通过 |
| **单输出按位置绑定** | `output.x = f(...)` 不要求左侧名字等于输出键 |
| **内建函数类型检查** | `len(int)` 被拒、`subsetOf` 两侧必须标量数组 |
| **模板检查独立** | `checkTemplateBody` 不依赖 flow 编译即可运行 |
| **作用域隔离** | function 进不了模板、helper 进不了 flow、内建两边共享 |
| **全局名空间** | 五类名字互斥；helper 不许覆盖内建/关键字；字段不许占函数名 |

### `cflows-traces`

| 场景 | 断言 |
|---|---|
| 序列化往返 | `serialize → deserialize` 结构不变 |
| 版本字段 | `TRACE_VERSION` 导出正确 |
| NodeDetail 收窄 | 按 `kind` 能拿到该类型独有字段 |

### 跨包集成（`integration/`）

一个**纯合成**的例子，覆盖全链路：

```
user.score > 60  ─┬─► prompt A ─┐
                  └─► prompt B ─┴─► output
```

走 `parse → check → lower → compile → dispatch`，LLM 用桩。
断言：两条分支互斥、输出正确、trace 结构完整。

## 四、本仓库如何使用

```jsonc
// packages/server/package.json
{
  "dependencies": {
    "@silvermelon233/cflows-schema": "^0.1.0",
    "@silvermelon233/cflows-engine": "^0.1.0",
    "@silvermelon233/cflows-dsl": "^0.1.0",
    "@silvermelon233/cflows-traces": "^0.1.0"
  }
}
```

**留在本仓库的**：

| 内容 | 原因 |
|---|---|
| `engine/db.ts` / `schema.ts` / `store.ts` | MySQL / Redis 存储（纯服务实现） |
| `engine/api.ts` | 场景编排（读契约、解析策略、trace 采集） |
| `scene/` | 场景契约（业务定义） |
| `source/` | 外部数据源（kb / case / memory / style） |
| `route/` | HTTP + OpenAPI 挂载 |
| `task/` | 任务队列 |
| `prompt/llm.ts` | LLM SDK 集成 |
| `trace/` 的 `Tracer` 类 | trace **采集**（格式定义已移到 traces 包） |

## 五、发布

**当前选择：仅 GHCR**（npmjs 无凭据）。

```bash
# .npmrc（本仓库与消费方都需要）
@silvermelon233:registry=https://npm.pkg.github.com
//npm.pkg.github.com/:_authToken=${GITHUB_TOKEN}
```

发布：
```bash
npm run build --workspaces
npm publish --workspaces
```

**消费方需要 token**：GitHub Packages 即使 public 包也要求认证。
文档里会写清楚（`GITHUB_TOKEN` 或 PAT 带 `read:packages`）。

## 六、迁移路线

| 阶段 | 内容 | 验证 |
|---|---|---|
| ✅ 1 | 建仓库（public）+ 骨架 + traces 包 | 发布 → 安装 → import 通过 |
| ✅ 2 | `cflows-schema` | schema 包单测全绿 |
| ✅ 3 | `cflows-engine` | engine 包单测全绿（含 z3） |
| ✅ 4 | `cflows-dsl` | dsl 包单测全绿 |
| ✅ 5 | 本仓库改为依赖发布版 | 616 单测 + 5 个验证脚本全绿 |
| ✅ 6 | 条件统一为 `Expr`（见二·五节） | cflows 107 测试全绿 |
| ✅ 7 | `subsetOf` 降级为内建函数、`isEmpty` 成为算子 | 三层模型落地 |
| ✅ 8 | 模板检查独立成单元（`checkTemplateBody`） | flow 编译 + 模板检查可分别跑 |
| ✅ 9 | 全局名空间（内建/function/helper/关键字/字段互斥） | 重名在注册期即拒 |
| ✅ 10 | 内建函数扩到 10 个（字符串/集合/时间） | 宿主业务 helper 从 24 → 16 |
| ✅ 11 | 类型必须唯一确定（空容器用类型变量 + 收敛后检查） | 顺序无关；无上下文即报错 |
| ✅ 12 | 空 prompt 拦在引擎里（fatal） | 漏传 templateRefs 不再静默产出空 prompt |
| ✅ 13 | `use` 多文件预处理（编译期合并） | 拆分前后 prompt 逐字相同 |
| ✅ 14 | `emitFlow`：AST → 源码（编辑层基础） | 5 份真实 flow 往返等价 |

**当前版本 `0.0.27`**，5 个包全部发布。

每个阶段独立可验证，避免一次大爆炸。

---

# 1.0 语言简化（0.0.27）

三处破坏性简化，都为了让「语句 ↔ 节点」一一对应，从而支撑可视化编辑。

## ① `if` 只带一条语句，没有 else

```flow
# 旧
if c1 { a; b; } else if c2 { c; } else { d; }

# 新
if c1: a;
if c1: b;
if !(c1) && c2: c;
if !(c1) && !(c2): d;
```

**语义没削弱**：`else` 的本质是「前面条件都不成立」，那本来就能用条件表达。
lower 之后每个分支都是带 `when` 的节点，`else` 只是 `when: not(any(...))` 的语法糖。

**z3 穷尽性证明照旧成立** —— 它看 `when` 的语义，不看语法里有没有 `else`。
实测三种写法都通过：

```text
if f == "a"                                ✅
if f == "b"                                ✅
if !(f elementOf ("a","b"))                ✅   ← 末档用 elementOf 一次排除
```

第三条是关键：19 连 `else if` 展开后末档本要写 18 个 `!`，改用
`!(f elementOf (...))` 后**一个元组搞定**，加档只需往元组里加值。

`if` 体内**不能再嵌套 if**（parser 报错），等价写法是 `if a && b: stmt`。

## ② `input` 语句删除

```flow
# 旧（已失效多年，不产生任何节点）
input request.history;
input request.students = students;

# 现在：直接读 input.*
output.x = input.history;
```

`input` 整棵树由 checker 从契约自动 seed（`env.seed("input", contract.input)`），
从来不需要声明。这条语句只剩误导作用。

## ③ 一条语句最多一个「外部操作」

外部操作 = 会产生节点、有外部副作用的那几种：

| 类别 | 是外部操作吗 |
|---|---|
| `llm.text` / `llm.object` | 是（花钱） |
| `prompt \`...\`` | 是（一个 prompt 节点） |
| 注册函数 `kb.search(...)` | 是（一次外部 IO） |
| 内建函数 `len` / `trim` / `join` | **不是**（纯值变换） |
| helper | **不是**（纯文本替换） |

原因：一条赋值语句只能产出一个节点。`a = f(g(x))` 里 `f`、`g` 各是一个节点，
但只有一个目标 —— lower 只能挑一个，**另一个静默消失**。

这不是理论问题。实测这个曾经能编译：

```flow
output.reply = llm.text(profile="main", user=llm.text(profile="main", user=u));
→ 只生成 1 个 llm 节点，内层整个丢掉，运行期少调一次模型
```

现在两条规则拦住它：

1. `verifyOneWorker` —— 一条语句里外部操作超过 1 个直接报错
2. `llm.*` 的实参**必须是字段引用** —— 因为 lower 的 `argField` 拿不到字段时
   返回 `""`，会静默产出空 prompt

正确写法是拆成两条语句：

```flow
t = kb.search(query=q);
output.reply = llm.text(profile="main", user=t);
```

## ④ 函数调用后面不能取字段

`a = f(x).b` **不合法**。要写两步：

```flow
r = f(x);        # 一步：调用，产出一个值
a = r.b;         # 一步：取字段
```

原因和「一条语句一个外部操作」同源：一条赋值只对应一个节点。
`f(x).b` 把「调用」和「取字段」压进一条语句，读的人看不出这里
有两个语义动作；多层 `f(x).a.b` 还要在类型推导、lower 的输出键映射、
运行期求值三处逐层下钻 —— 而收益只是省一条赋值。

### 需要多字段结果时，函数返回一个对象

单返回值是语言的统一约定，所以「分档结果 + 汇总统计」这类多字段
结果**包成一个对象**返回：

```ts
// 函数侧：一个输出键 result，里面是对象
outputs: { result: z.object({ rows: ..., count: ... }) }
```

```flow
r = screen.assign(tiers=input.tiers, students=input.students);
output.assignments = r.result.assignments;
```

### 左侧可以是路径

被禁止的只是**右侧**的投影。左侧写成路径完全允许：

```flow
output.ns.block = memory.studentOntology(stuId=input.stuId, history=input);  ✅
output.ns.block = memory.studentOntology(...).block;                          ❌
```

单输出函数按**位置**绑定：输出键叫什么不影响左侧写什么。
`output.text = text.splitMessages(text=reply)` 完全合法（输出键是
`messages`，左侧是 `output.text`）。

### helper 是例外

模板 `${...}` 里没有赋值语句，`${basic(p).city}` 是取 helper 返回
对象字段的**唯一**写法。helper 不产生节点、不进 flow 语句，所以不受
这条规则约束。

## prompt 是另一门语言

以上限制**不进入 prompt 正文**。模板里的 `${...}` 由模板检查器单独负责，
`${trim(join(x, ","))}` 照常可以嵌套 —— 那是立即求值，不产生节点。

## 附：语句 ↔ 节点不变量

```text
赋值（assign）    恰好 1 个 worker 节点
fail              恰好 1 个 fail 节点
helper 定义       恰好 0 个节点
if                0 个（条件压到底下那条语句上）

外加整份 flow 至多 1 个 output 汇聚节点（全局，不属于任何语句）
```

固化在 `packages/dsl/test/stmt-node-invariant.test.ts`（14 条）。
