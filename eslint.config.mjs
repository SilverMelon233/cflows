// ESLint flat config（ESLint 9）。
//
// 目标：**防止已清理的坏味道回潮**，而不是一次性刷满严格规则。
// 规则刻意保持低噪：
//   - unused 变量 → error（这是我们反复清理的那类）
//   - 显式 any   → warn（边界 cast 不少，先不拦死）
//   - 其余用 recommended，但关掉对现有代码噪音大的几条
import js from "@eslint/js";
import tseslint from "typescript-eslint";

export default tseslint.config(
  {
    ignores: ["**/dist/**", "**/node_modules/**", "**/*.d.ts", "**/coverage/**"],
  },
  js.configs.recommended,
  ...tseslint.configs.recommended,
  {
    files: ["**/*.ts"],
    rules: {
      // 我们反复清理的就是这类：未用变量/参数。允许 `_` 前缀占位。
      "@typescript-eslint/no-unused-vars": [
        "error",
        {
          argsIgnorePattern: "^_",
          varsIgnorePattern: "^_",
          caughtErrorsIgnorePattern: "^_",
          ignoreRestSiblings: true,
        },
      ],
      // `any` 在第三方边界（z3 / chevrotain / zod 私有）仍会出现，先 warn 不拦死。
      "@typescript-eslint/no-explicit-any": "warn",
      // 这两条对现有代码噪音大、且不是我们关心的点，关掉。
      "@typescript-eslint/no-empty-object-type": "off",
      "@typescript-eslint/no-require-imports": "off",
      "no-empty": ["error", { allowEmptyCatch: true }],
    },
  },
  {
    // 测试允许更宽松（大量 as never / 非空断言做夹具）
    files: ["**/test/**/*.ts", "**/integration/**/*.ts"],
    rules: {
      "@typescript-eslint/no-explicit-any": "off",
      "@typescript-eslint/no-non-null-assertion": "off",
      // 测试夹具里常写 \$ 表示字面 $（模板插值测试），这是刻意的
      "no-useless-escape": "off",
    },
  },
);
