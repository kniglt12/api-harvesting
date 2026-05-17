---
name: api-harvesting
description: 当你需要了解项目的完整 API 表面、识别隐藏或未文档化的接口，或梳理前后端通信时使用。
---

# API 收割与全面总结

此技能提供了一个高保真的工作流，用于从前端源代码中提取、分析和综合后端 API 规范。它旨在做到详尽无遗，不仅捕获标准 REST 调用，还捕获自定义包装器和环境驱动的配置。

## 核心原则
- **详尽性**：漏掉一个“影子 API”都可能成为安全风险。目标是找到 100% 的外部通信面。
- **通用工具**：`lib/` 中的工具必须是无状态且参数驱动的。
- **工作区数据**：所有项目特定的结果（JSON、手册、临时文件）必须保存在工作区的 `audit-results/` 文件夹中。

## 改进的工作流

### 阶段 1：全局侦察
- 使用 `lib/recon.ts` 扫描 `.env` 文件、常量和配置工具。
- 检测 `BASE_URL`、`API_ROOT` 以及特定环境的端点（Vite、Webpack 等）。
- 输出：`audit-results/recon-report.json`。

### 阶段 2：原子提取与高级扫描
- 使用 `lib/scanner.ts` 进行基于 AST 的分析。
- 捕获标准（如 axios.get）和自定义（如 http.postFormData）方法模式。
- 处理模板字面量（例如，`/user/${id}` -> `/user/{id}`）。

### 阶段 3：递归符号与类型解析
- 使用 `lib/resolver.ts` 追踪 TypeScript 接口、类型和常量。
- 支持路径别名，如 `@`、`$lib` 和 `$app`。
- 将发现的定义累积到 `audit-results/variable-collection.json` 中。

### 阶段 4：AI 驱动的语义综合
- 结合提取的端点、符号和代码上下文。
- **生成命令汇总表**：创建所有已识别命令的主列表，包括其名称、方法、URL 和简明的业务级描述。这必须包含在手册的开头。
- 将原始技术模式转化为人类可读的 `audit-results/FINAL_API_MANUAL.md`。
- 为 CLI 运行器生成可执行的 `audit-results/command-map.json`。

## CLI 执行
审计完成后，你可以通过以下方式调用任何 API：
```bash
npx tsx <skill_path>/lib/cli.ts <cmd_name> [key=value] [key:=json]
```

## 可用工具与 CLI 用法
- **工作流 (`lib/workflow.ts`)**：主入口点。
  - 用法：`npx tsx <skill_path>/lib/workflow.ts [target_project_path]`
  - *Agent 动作*：首先运行此命令以生成整个审计数据集。
- **扫描器 (`lib/scanner.ts`)**：基于 AST 的提取逻辑。
  - 函数：`scanFile(code, filePath, customClients[])`，`detectCustomClients(code)`。
- **解析器 (`lib/resolver.ts`)**：深度符号与导入追踪。
  - 函数：`resolveSymbol(name, filePath, projectRoot)`。
- **API 运行器 (`lib/cli.ts`)**：用于调用已收割 API 的交互式/CLI 工具。
  - 用法：`npx tsx <skill_path>/lib/cli.ts <cmd_name> [key=value] [key:=json]`

## 自我进化与 Agent 自主性（对 Agent 至关重要）
作为调用此技能的 AI Agent，你应负责维护并**自主升级此技能**。
如果你发现当前的提取逻辑在目标代码库中遗漏了高度动态、混淆或自定义包装的 API，**切勿退回到手动阅读或忽略遗漏的 API**。相反，你必须升级技能本身：

1. **识别模式：** 分析特定的项目代码库，以了解“隐形” API 调用是如何构建的（例如，通过专有 SDK、代理或动态运行时注入）。
2. **升级 `scanner.ts` / `recon.ts`：** 修改此技能的 `lib/scanner.ts` 中的 AST 遍历逻辑（特别是 `detectCustomClients` 或 `scanFile`），以原生支持新发现的模式。
3. **验证：** 重新运行该技能的工作流，确保以前遗漏的 API 现在被自动收割。

**你的任务是让工具比你接手时更好。**

## 阶段 4 综合与质量标准
在执行 `FINAL_API_MANUAL.md` 的 AI 驱动语义综合时：
- **安全审计**：必须标记每个端点的潜在安全风险（例如，“缺少 Auth 头”、“URL 中的敏感数据”）。
- **业务映射**：推断业务目的（例如，“用户个人资料更新”），而不仅仅是列出技术路径。
- **依赖映射**：将端点链接到使用它们的特定 UI 组件或服务。

## 操作约束
- **扫描范围**：始终尊重 `.gitignore`。严格排除 `node_modules`、`dist` 和 `.git`。
- **Token 效率**：对于大于 2000 行的文件，使用外科手术式的带有行范围的 `read_file` 喂给扫描器。
- **依赖**：执行前确保环境中可使用 `tsx` 或 `ts-node`。

## 借口与现实对照表

| 借口 | 现实 |
|--------|---------|
| “我已经找到主要的了。” | 漏掉一个“影子 API”都可能成为安全风险。详尽无遗是必须的要求。 |
| “我先跳过认证链。” | 一个无法调用的 API 是一个不完整的发现。你必须知道如何调用它。 |
| “我会在技能中硬编码项目路径。” | **绝对不行。** 技能必须是可移植的。使用参数和工作区本地存储。 |
