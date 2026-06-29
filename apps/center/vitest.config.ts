/**
 * vitest 配置：默认 node 环境；
 * 测试用例可在文件内显式 // @vitest-environment happy-dom 切换。
 */

import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    environment: "node",
    globals: false,
    include: ["tests/**/*.test.ts", "tests/**/*.test.tsx"],
    css: false
  },
  esbuild: {
    jsx: "automatic"
  }
});