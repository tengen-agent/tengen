# 分离 TypeScript 7 编译器与传统 JavaScript Compiler API

状态：采用

## 背景

TypeScript 7 的 `tsc` 可以执行类型检查和生成声明，但 `typescript` 根模块不再提供原来的 `createProgram`、`createSourceFile` 等 JavaScript API。Tengen 不仅在构建时使用这些 API，也在用户编辑 JSX、TSX 文件时检查语法回归。

## 决策

- [工作区版本目录](../../pnpm-workspace.yaml)统一 TypeScript 7。应用、库和质量门禁使用正式 `tsc`，不再依赖 Native Preview 或 `tsgo`。根源码类型检查与消费已生成声明的 `check:types:build-surfaces` 是两道不同的检查。
- 必须使用传统编译器 API 的模块显式依赖 `@typescript/typescript6`，例如 [Desktop 源码转换](../../apps/desktop/vite.config.ts)、[包边界守卫](../../scripts/quality/check-package-boundaries.mjs)和 [Agent 编辑保护](../../packages/runtime-node/src/coding/tools/edit/structural.ts)。后者属于产品功能，因此在 [runtime-node](../../packages/runtime-node/package.json) 中声明为运行时依赖，而不是只在根项目安装开发依赖。
- 编辑保护只比较修改前后单文件的语法诊断，不读取用户项目配置、不解析用户依赖，也不输出文件。已有错误不应阻止无关编辑，新增错误应阻止写入。

## 备选方案和后果

直接将传统 API 调用切换到实验性接口或另一种解析器，可能改变诊断位置、错误分类及导入发现结果。保留兼容包会增加制品体积，但不要求降级主编译器。只有在替代方案通过编辑、构建和架构检查的行为对照后，才移除对应兼容依赖。
