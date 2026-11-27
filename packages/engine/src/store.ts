/**
 * `StoredFlow` / `StoredNode` 的**类型定义在 schema 包**（它们是纯数据形状，
 * 与存储实现无关）。
 *
 * 这里只做 re-export，让 engine 的内部模块不必都改成跨包导入 ——
 * 同时明确一点：**这个文件不再包含任何存储实现**。
 * 存库（MySQL / Redis / 对象存储）是宿主的事。
 */
export * from "@silvermelon233/cflows-schema";

export function validateFieldPaths(
  table: ReadonlyMap<string, unknown>,
  paths: readonly string[],
): string[] {
  const roots = new Set([...table.keys()].map((k) => k.split(".")[0]!));
  const bad: string[] = [];
  for (const p of paths) {
    const root = p.split(".")[0]!;
    if (!roots.has(root) && !p.startsWith("output.")) bad.push(p);
  }
  return bad;
}
