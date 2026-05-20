---
name: api-harvesting
description: 从前端源码中提取、分析和综合后端 API 规范。当需要了解项目 API 表面、识别隐藏接口、梳理前后端通信或执行安全审计时使用。
---

# API 收割 (API Harvesting)

此技能提供一个高保真工作流，从前端源码中 100% 提取后端通信面，并生成具备业务语义的 API 手册。

## 核心原则

- **详尽性**：漏掉一个"影子 API"都可能成为风险。目标是 100% 覆盖。
- **绝对准确性 (Zero Hallucination)**：所有提取结果必须具备 100% 代码依据。严禁凭空推断参数或枚举值。无法证实的参数必须标记为"未知"。
- **工作区隔离**：所有产物（JSON、手册、临时文件）必须保存在项目根目录的 `audit-results/` 文件夹中。
- **严格按步骤执行**，不可跳步。

## 工作流

### 阶段 1：集成扫描 (Integrated Scan)

单次遍历源码，同时完成环境侦察（识别 `.env`、常量、`BASE_URL`）与 API 原子提取（捕获 `request`/`axios`/`fetch` 调用并关联 TS 类型）。

- **执行**：`npx tsx scripts/workflow.ts [target_project_path]`
- **约束**：
  - 尊重 `.gitignore`，严格排除 `node_modules`、`dist`、`build`。
  - 对大文件（>2000行）使用分页读取喂给扫描器。
- **产出**：
  - `audit-results/recon-report.json`: 符号表与配置。
  - `audit-results/command-map.json`: 初始 API 表面。
  - `audit-results/variable-collection.json`: 关联的类型定义。

### 阶段 2：AI 驱动的变量与枚举解析

**目标**：查清每个接口的确切参数、类型及可选枚举值，并消除所有动态占位符。

**操作步骤**：

1. **数据切分**：运行 `npx tsx scripts/prepare_agent_chunks.ts [target_project_path]`，将 command-map.json 切分为适合 Agent 一次阅读的 JSON 小块。
2. **符号溯源与去噪**：
   - **区分定义与调用**：判别每个条目是"接口定义处"（如 `src/api/`）还是"接口调用处"（如 `src/store/`）。
   - **动态端点闭环**：对于标记为 `[DYNAMIC_...]` 的条目，检查该文件头部的导入语句，锁定被调用函数的来源，跳转解析找到真正的 URL 和方法。如果该 DYNAMIC 条目只是对已识别接口的调用，将其标记为 `alias` 并关联至主接口，或在最终合成中剔除。
   - **负载结构提取**：溯源 TS 接口，提取 Payload 结构：
     - **保留可选性**：明确区分必填与非必填字段（使用 `required: true/false` 或保留 `?` 标识）。
     - **完整性**：禁止"总结式"提取，必须列出代码中定义的所有字段。
     - **联合类型处理**：对于 `A | B` 类型的 Payload，必须在字典中完整保留其分支逻辑。
   - **严禁推断业务逻辑**：所有枚举值必须附带代码文件溯源。
3. **生成字典**：保存至 `audit-results/resolved_semantics/chunk_X_vars.json`。

**Schema 规范 — `command-map.json` 条目结构**：

每个 API 条目必须严格遵守字段分离原则，**禁止**将请求体混入 `params`：

```jsonc
{
  "cmd.name": {
    "url": "/path/{id}",           // 含路径参数占位符
    "method": "POST",
    "params": [                    // 仅存放 path / query 参数
      {
        "name": "id",
        "type": "string",
        "location": "path",        // "path" | "query"
        "required": true,
        "description": "..."
      }
    ],
    "payload": {                   // 独立顶层字段，存放请求体结构
      "field1": {
        "type": "string",
        "required": true,
        "description": "..."
      },
      "field2": {
        "type": "string",
        "required": false,
        "enum": ["a", "b"],
        "description": "..."
      }
    },
    "description": "业务语义描述",
    "sourceFile": "src/api/xxx.ts",
    "lineNumber": 42
  }
}
```

- GET / DELETE 等无请求体的接口：**省略** `payload` 字段。
- `params` 为空时写 `[]`，**不得**在其中放入 `location: "body"` 的条目。

### 阶段 3：语义综合

**目标**：在准确的数据字典基础上，通过合并与增强生成最终的命令映射。

**操作步骤**：

1. **执行合并脚本**：运行 `npx tsx scripts/resolver.ts [target_project_path]`。该脚本扫描 `resolved_semantics/` 下的所有 JSON，原子化执行以下任务：
   - **去噪**：根据 `denoise_rules` 剔除冗余条目。
   - **拆分**：将具备多路径逻辑的 DYNAMIC 接口拆分为独立的命令。
   - **回填**：将 AI 推断的业务描述（`description`）和字段业务含义注入主干。
2. **全局去噪与去重**：优先保留 `src/api/` 或定义层产生的条目，删除调用层的副本。
3. **质量审计**：抽样检查 `description`，确保无机械模板残留。
4. **生成最终 command-map.json**：合并后的命令映射即为最终产出的 API 表面。

### 阶段 4：CLI 与手册生成

**目标**：将收割成果转化为可直接交互的命令行工具和文档。

**操作步骤**：

1. **手册生成**：运行 `npx tsx scripts/generate_manual.ts [target_project_path]`，输出 `FINAL_AI_ANALYZED_MANUAL.md`。
2. **CLI 验证**：使用 `npx tsx scripts/cli.ts <cmd_name> [key=value]` 验证接口连通性。
3. **占位符清零审计**：在最终 `command-map.json` 中搜索 `[DYNAMIC]`，匹配结果必须为 **0**。若有残留，回到阶段 2 重新溯源。

## CLI 使用方式

```bash
# 列出所有可用命令
npx tsx scripts/cli.ts --list

# 查看命令帮助
npx tsx scripts/cli.ts <cmd_name> --help

# 执行命令
npx tsx scripts/cli.ts <cmd_name> id=123 key=value
```

环境变量：
- `PROJECT_PATH`：目标项目路径（默认为当前目录）
- `BASE_URL`：API 基础 URL
