---
name: api-harvesting
description: 当你需要了解项目的完整 API 表面、识别隐藏或未文档化的接口，或梳理前后端通信时使用。
---

# API 收割与全面总结

此技能提供了一个高保真的工作流，用于从前端源代码中提取、分析和综合后端 API 规范。它旨在做到详尽无遗，不仅捕获标准 REST 调用，还捕获自定义包装器和环境驱动的配置。

## 核心原则
- **详尽性**：漏掉一个“影子 API”都可能成为安全风险。目标是找到 100% 的外部通信面。
- **绝对准确性声明 (Zero Hallucination)**：所有提取的接口、参数、枚举值和业务逻辑推断**必须具备 100% 的代码依据**。Agent（你）绝对不能凭借通用预训练知识进行猜想或凭空推断。任何无法从 AST 或通过 `grep_search` 在源代码中明确证实的参数选项，必须标记为“未知”，绝不可编造。
- **通用工具**：`lib/` 中的工具必须是无状态且参数驱动的。
- **工作区数据**：所有项目特定的结果（JSON、手册、临时文件）必须保存在工作区的 `audit-results/` 文件夹中。

## 改进的工作流

### 阶段 1：全局侦察
- 使用 `lib/recon.ts` 扫描 `.env` 文件、常量和配置工具。
- 检测 `BASE_URL`、`API_ROOT` 以及特定环境的端点（Vite、Webpack 等）。
- 输出：`audit-results/recon-report.json`。

### 阶段 2：原子提取与高级扫描
- 使用 `lib/scanner.ts` 进行基于 AST 的分析。
- 捕获标准（如 axios.get）和自定义（如 http.postFormData、socket.emit）方法模式。
- 处理模板字面量（例如，`/user/${id}` -> `/user/{id}`）。


### 阶段 3：AI 驱动的 100% 纯净变量与枚举提取 (无语义推断)
- **目标**：彻底查清每个接口需要传什么参数、参数的类型是什么、如果是状态字段（如 state/filter）它的可选枚举值到底有哪些。
- **操作步骤 (Agent SOP)**：
  1. 运行 `npx tsx <skill_path>/lib/prepare_agent_chunks.ts [target_project_path]` 将提取出的 JSON 字典切分为多个小的 Chunk 文件 (存放于 `audit-results/chunks/`)。
  2. Agent（你）需要主动读取这些 `chunk_X.json` 文件。
  3. **绝对禁止**在这一阶段推断任何业务逻辑！你只是一个“找代码”机器。通过阅读 AST 切片数据，顺藤摸瓜（使用 `grep_search` 或追踪 AST），在源码中把 `payload` 里的动态变量和所有枚举值全部找出。
  4. 生成一份包含完整 Payload 结构、变量类型和确凿 Enum 选项的数据字典，保存至 `audit-results/resolved_semantics/chunk_X_vars.json`。所有的枚举值必须附带代码文件溯源（绝对不允许幻觉编造）。

### 阶段 4：AI 驱动的业务逻辑推断与语义综合
- **目标**：在阶段 3 提供了 100% 准确的接口全貌后，再进行“业务逻辑推断”。
- **操作步骤 (Agent SOP)**：
  1. Agent（你）接手阶段 3 产出的 `chunk_X_vars.json` 字典。
  2. 凭借强大的语义判断能力，综合接口的 URL、请求方法、完全解析出的 Payload 结构以及源码上下文，来准确推断该接口的真实业务含义。
  3. 严格遵循以下结构输出每个接口，严禁分类或包含 Chunk 名称。直接平铺输出每一条接口：
     - **接口路径**: `/api/example`
     - **请求方法**: `GET/POST/...`
     - **业务逻辑**: 结合上下文推断出的具体业务作用。
     - **参数说明**: 列表形式说明每个参数。
     - **完整示例**: 提供一个代码块形式的完整调用示例（如包含 URL 和 Payload 的 JSON/HTTP/cURL 请求）。
  4. 将推断后的高质量 Markdown 说明格式化，并追加到最终的 `FINAL_AI_ANALYZED_MANUAL.md` 手册中。
  5. 循环阶段 3 和 4 的步骤，直到所有 Chunk 分析完毕。

## CLI 执行
审计完成后，你可以通过以下方式调用任何 API：
```bash
npx tsx <skill_path>/lib/cli.ts <cmd_name> [key=value] [key:=json]
```

## 可用工具与 CLI 用法
- **工作流 (`lib/workflow.ts`)**：主入口点。
  - 用法：`npx tsx <skill_path>/lib/workflow.ts [target_project_path]`
  - *Agent 动作*：首先运行此命令以生成整个审计数据集。
- **Agent 数据投喂器 (`lib/prepare_agent_chunks.ts`)**：将 JSON 数据切割为小块，供 Agent 单独分析。
  - 用法：`npx tsx <skill_path>/lib/prepare_agent_chunks.ts [target_project_path]`
- **手册生成器 (`lib/generate_manual.ts`)**：(备用) 自动转译 Markdown，但缺乏深度 AI 推理。
  - 用法：`npx tsx <skill_path>/lib/generate_manual.ts [target_project_path]`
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
