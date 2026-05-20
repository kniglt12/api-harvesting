---
name: api-harvesting
description: 从前端源码中提取、分析和综合后端 API 规范。当需要了解项目 API 表面、识别隐藏接口、梳理前后端通信或执行安全审计时使用。
---

# API 收割 (API Harvesting)

此技能实现**两层提取架构**，从前端源码中高覆盖率地提取后端 API 通信面。

## 核心原则

- **详尽性**：宁可误报，不可漏报。目标是 100% 覆盖。
- **绝对准确性 (Zero Hallucination)**：所有确定提取结果必须具备 100% 代码依据。无法静态确定的内容标记为"待 AI 解析"，不凭空推断。
- **工作区隔离**：所有产物保存在项目根目录的 `audit-results/` 文件夹中。
- **严格按步骤执行**，不可跳步。

## 两层提取架构

```
第一层：宽匹配扫描 (Babel AST)
  ├─ 5 条宽匹配规则 → 标记"这里可能有 API 调用"
  ├─ 产出：resolved（确定） + unresolved（可疑）
  └─ 宁可多报，不可漏报

第二层：AI 精读 (仅处理 unresolved)
  ├─ 跨文件变量追踪 → 解析路由表常量
  ├─ SDK 封装展开 → 追踪到最终 HTTP 调用
  ├─ 定义/调用区分 → alias 合并
  └─ 产出：完整 API 字典
```

## 工作流

### 阶段 1：宽匹配扫描

执行 `npx tsx scripts/workflow.ts [target_project_path]`

扫描引擎用 **5 条规则** 检测 API 调用：

| 规则 | 说明 | 覆盖场景 |
|------|------|---------|
| HTTP 方法名宽匹配 | 任何 `XXX.get()` / `XXX.post()` 都标记 | 自定义客户端、第三方 SDK |
| 全局客户端表匹配 | Pass 1 构建 import 图 → Pass 2 匹配 | axios, fetch, 自定义 apiClient |
| 字符串启发式 | 匹配 `/api/*` `/v1/*` `/rest/*` 等路径模式 | 路由常量定义 |
| 对象配置模式 | 检测 `{ url: '...', method: '...' }` 在调用参数中 | axios(config), fetch(url, config) |
| HTTP 直接调用 | `fetch()` `request()` `api()` 直接调用 | 简洁调用风格 |

**产出：**
- `audit-results/scan-resolved.json` — 确定条目
- `audit-results/scan-unresolved.json` — 可疑条目（待 AI 解析）
- `audit-results/recon-report.json` — 符号表与环境变量
- `audit-results/command-map.json` — 综合命令映射（含 resolved + unresolved）
- `audit-results/variable-collection.json` — 类型定义集合

### 阶段 2：AI 精读（仅处理 unresolved 条目）

**目标**：对第一层无法静态确定的条目做精确解析。

**操作步骤**：

1. **数据切分**：运行 `npx tsx scripts/prepare_agent_chunks.ts [target_project_path]`，将 unresolved 条目切分为 AI 可处理的小块（默认每块 20 条）。

2. **逐块分析**：AI 依次读取 `audit-results/resolved_semantics/chunk_X.json`，对每个条目：
   - **跨文件追踪**：根据 `sourceFile` 和 `imports` 信息，读取相关源文件
   - **变量解析**：追踪变量定义（如 `API_ROUTES.USER_LIST` → 路由表 → `/api/users`）
   - **SDK 展开**：追踪封装层调用（如 `this.api.get()` → class 定义 → 最终 HTTP 调用）
   - **定义/调用区分**：如果该条目只是对已解析接口的消费，标记为 `alias` 合并

3. **保存结果**：每个分片产出 `chunk_X_vars.json`，包含解析后的 URL 和语义描述。

### 阶段 3：语义综合与合并

运行 `npx tsx scripts/resolver.ts [target_project_path]`，自动：
- **去噪**：根据 `denoise_rules` 剔除冗余条目
- **合并**：将 AI 解析的 unresolved → resolved 回填到主 command-map
- **去重**：同 URL + 同 method 的去重
- **语义增强**：注入 AI 推断的业务描述

### 阶段 4：CLI 与手册生成

1. **生成手册**：`npx tsx scripts/generate_manual.ts [target_project_path]`
2. **CLI 验证**：`npx tsx scripts/cli.ts <cmd_name> [key=value]`
3. **质量审计**：检查最终 command-map.json 中 unresolved 是否全部处理

## Schema 规范 — command-map.json 条目结构

```jsonc
{
  "globalConfig": {
    "baseUrl": "https://api.example.com"
  },
  "resolved": [
    {
      "url": "/api/users/{id}",
      "method": "GET",
      "params": [
        { "name": "id", "type": "string", "location": "path", "description": "用户 ID" }
      ],
      "payload": {
        "name": { "type": "string", "required": true, "description": "用户名" }
      },
      "description": "获取用户详情",
      "sourceFile": "src/api/user.ts",
      "lineNumber": 42,
      "resolved": true
    }
  ],
  "unresolved": [
    {
      "url": "[variable_url]",
      "method": "GET",
      "description": "[待 AI 解析] variable_url: this.$http.get(ROUTES.USER_LIST)",
      "sourceFile": "src/store/user.ts",
      "lineNumber": 58,
      "resolved": false
    }
  ]
}
```

## CLI 使用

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
