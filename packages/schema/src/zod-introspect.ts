/**
 * **zod 内部结构的单点访问**（`_zod.def.*`）。
 *
 * zod v4 没有公开 API 去内省「这个 schema 是什么种类、内层是什么」。业务
 * 需要判断 `optional` / `nullable` / `array element` / `object shape`…
 * 这些信息只在私有的 `schema._zod.def` 上。
 *
 * 与其在 6 个文件里各写一遍 `(s as unknown as {...})._zod?.def?.type`，
 * 把**唯一那处会随 zod 版本变的耦合**收敛到这里。所有调用方都只碰这个
 * 具名、可测试的视图，不直接 cast。
 *
 * ## 风险
 *
 * 这是对 zod 私有结构的依赖 —— zod 大版本升级时只需改这一个文件。
 * 若未来 zod 暴露了公开内省 API，把这里换成它即可，调用方不变。
 */

/** `_zod.def` 里我们会读到的字段（其余忽略）。 */
export interface ZodDefView {
  readonly type?: string;
  readonly innerType?: unknown;
  readonly element?: unknown;
  readonly shape?: Record<string, unknown>;
  readonly optin?: unknown;
}

/**
 * 取一个 zod schema 的 `_zod.def` 视图。非 zod 对象返回 `undefined`。
 *
 * 这是本仓库里**唯一**允许访问 `_zod` 的地方（其余代码用这个函数）。
 */
export function zodDef(schema: unknown): ZodDefView | undefined {
  if (!schema || typeof schema !== "object") return undefined;
  const v = schema as { _zod?: { def?: ZodDefView } };
  return v._zod?.def;
}

/** 取一个 zod schema 的 `description`（未设则 null）。 */
export function zodDescription(schema: unknown): string | null {
  if (!schema || typeof schema !== "object") return null;
  const d = (schema as { description?: unknown }).description;
  return typeof d === "string" ? d : null;
}

/**
 * 若调用方调过 `extendZodWithOpenApi(z)`，`zod` schema 上就有 `.openapi(id)`
 * 方法（用来给递归 schema 挂 refId，避免 `zod-to-openapi` 无限展开）。
 *
 * cflows **不绑定** `@hono/zod-openapi`，所以这里只能按鸭子类型探测这个
 * 可选方法。有就调用挂 refId，没有就原样返回 —— 这是本仓库第二处、也是
 * 最后一处刻意的 zod 扩展边界。
 */
export function withRefId<T>(schema: T, id: string): T {
  const maybe = schema as { openapi?: (id: string) => unknown };
  return typeof maybe.openapi === "function" ? (maybe.openapi(id) as T) : schema;
}
