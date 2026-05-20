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

## 提取架构

```
第一层：宽匹配扫描 (Babel AST)
  ├─ 5 条宽匹配规则 → 标记"这里可能有 API 调用"
  ├─ 产出：resolved（确定） + unresolved（可疑）
  └─ 宁可多报，不可漏报

Synthesis：语义综合
  ├─ 统一 CommandSpec 结构 → command-map.json
  └─ URL 参数提取 + payload 标记 + import 映射

预处理层：算法去噪 (纯正则/规则)
  ├─ URL 清洗 + 方法标准化 + 外部URL过滤 + 无斜杠URL过滤
  ├─ 在 AI 精读之前剔除明显噪声
  └─ 产出：干净的 unresolved 列表

第二层：AI 精读 (仅处理预处理后的 unresolved)
  ├─ 跨文件变量追踪 → 解析路由表常量
  ├─ SDK 封装展开 → 追踪到最终 HTTP 调用
  ├─ 定义/调用区分 → alias 合并
  ├─ Payload 变量追踪 → 提取字段名和类型（禁止标记"需人工确认"）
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
- `audit-results/variable-collection.json` — 类型定义集合

### 阶段 2：语义综合

`synthesis.ts` 将两类条目统一为 `CommandSpec` 结构，写入 `command-map.json`。

- 从 URL 中提取 `{param}` 占位符，匹配 `paramTypes` 确定参数类型
- 为 payload 生成结构标记（`_type` 待后续展开，`_source` 记录数据来源）
- 保留源文件、行号、代码片段、import 映射等上下文

**产出：** `audit-results/command-map.json`

---

### 阶段 3：预处理 & 算法去噪（切块前）

**目标**：在 AI 精读之前，用纯算法/正则手段剔除明显噪声，减少 AI 浪费。此阶段不依赖源码语义理解。

**在运行 `prepare_agent_chunks.ts` 之前执行**，处理 command-map.json 中 resolved 和 unresolved 的所有条目：

1. **URL 清洗**：去除 `encodeURIComponent()` / `decodeURIComponent()` / `slugify()` 包装，简化复合属性访问（`ajaxify.data.uid` → `uid`, `a.b.c` → `c`）
2. **方法标准化**：`DEL` → `DELETE`；移除非 HTTP 方法（`ATTR`, `FIND`, `DATA`, `SERIALIZE`, `HOOK` 等 jQuery/Map/Set 误报）
3. **外部 URL 过滤**：URL 以 `http://` 或 `https://` 开头的第三方 API 调用直接移除（如 `fetch('https://api.fontawesome.com')`），不是项目自身后端 API
4. **无斜杠 URL 过滤**：URL 不以 `/` 或 `[` 开头的 GET/DELETE 条目，检查 snippet 中是否为 `components.get()` / `Settings.get()` / `Map.get()` / `URLSearchParams.delete()` / `headers.get()` / `.get(0)` / `.map(...).get()` 等误报
5. **参数重建**：URL 清洗后参数名可能改变（如 `ajaxify.data.uid` → `uid`），检查 params 名称不匹配后重新生成
6. **Payload 变量检测**：POST/PUT/PATCH 无 payload 的条目，从 snippet 正则提取变量名（`api.put(url, varName)`），标记 `_variablePayload` 供 AI 阶段追踪

**效果**：进入 AI 精读的条目已是算法预筛选后的结果，不包含明显非 API 噪声。

执行方式：`npx tsx scripts/resolver.ts [target_project_path] --preprocess-only`

---

### 阶段 4：AI 精读（仅处理 unresolved 条目）

**目标**：对预处理后仍无法静态确定的条目做精确解析。

**操作步骤**：

1. **数据切分**：运行 `npx tsx scripts/prepare_agent_chunks.ts [target_project_path]`，将 unresolved 条目切分为 AI 可处理的小块（默认每块 20 条）。

2. **逐块分析**：AI 依次读取 `audit-results/resolved_semantics/chunk_X.json`。

   **关键规则：随读随改** — 每读完一个 chunk 必须立即完成分析并写回，再读下一个 chunk。各 chunk 之间相互独立，不得等所有 chunk 读完再批量处理。这样可以确保：
   - 每个 chunk 的分析不会被后续 chunk 的噪声干扰
   - 写入的文件可随时被 resolver 增量消费
   - 长会话压缩时不会丢失已完成的分析结果

   对每个条目：
   - **跨文件追踪**：根据 `sourceFile` 和 `imports` 信息，读取相关源文件
   - **变量解析**：追踪变量定义（如 `API_ROUTES.USER_LIST` → 路由表 → `/api/users`）
   - **SDK 展开**：追踪封装层调用（如 `this.api.get()` → class 定义 → 最终 HTTP 调用）
   - **定义/调用区分**：如果该条目只是对已解析接口的消费，标记为 `alias` 合并

3. **保存结果**：将分析结果直接写回对应的 `chunk_X.json` 文件，包含三类数据：

   **`denoise_rules`** — 全局去噪规则，按模式匹配移除噪声条目：
   ```json
   { "action": "remove", "pattern": "src/requests/http.ts", "target": "unresolved" }
   ```
   - `target`：`"resolved"` | `"unresolved"` | `"both"`，指定作用于哪类条目
   - `pattern`：匹配 `sourceFile`（路径用 `/`）或 `description` 中包含该字符串的条目
   - 典型去噪场景：HTTP 客户端框架内部方法（`http.ts` 中的 `get`/`post` 等）、本地缓存读取（`map.get()`）

   **`resolutions`** — 逐条目解析，key 为 chunk 中的 `id`：
   ```json
   "unresolved_17": {
     "sourceFile": "src\\requests\\recruitment\\getWrittenTest.ts",
     "lineNumber": 4,
     "resolved_url": "/recruitments/{rid}/file/{group}/WrittenTest",
     "method": "GET"
   }
   ```
   三种解析方式：
   - **直接解析**：提供 `resolved_url` + `method`，条目移入 resolved
   - **别名合并**：提供 `alias_to`（如 `"GET /user/me"`）+ `denoise_action: "remove"`，条目从 unresolved 移除（不新增，避免重复）
   - **一对多拆分**：提供 `splits: [{resolved_url, method}, ...]`，一个条目拆成多个 resolved
   - **Payload 变量追踪**（随读随改）：对于 `_variablePayload` / `_undetected` 标记的条目，AI 必须读取源文件追踪变量构造：
     - 如果 `api.post(url, {})` 或 `api.put(url)` 无第二参数 → 标记为 toggle 操作（`_source: "toggle-action"`, `_empty: true`）
     - 如果 `api.put(url, someVar)` → 向上追踪 `someVar` 的赋值表达式，提取字段名和类型
     - 序列化表单（`form.serializeObject()`）→ 标注 `_serialized` 来源，字段由表单动态定义
     - **禁止**标记为"需人工确认"然后跳过 — AI 必须自己完成追踪

   **`enrichments`** — 按 URL 精确匹配注入语义描述（先精确匹配，再 normalized 匹配）：
   ```json
   "/recruitments/{rid}": {
     "description": "按招募 ID 获取招募详情（名称、截止时间等）"
   }
   ```
   - key 必须与 resolved 条目的 `url` 完全一致（精确匹配，非子串）
   - description 需有业务含义，不得为 `"获取: /path"` 模板文本

### 阶段 5：语义综合与合并

运行 `npx tsx scripts/resolver.ts [target_project_path]`。

> 算法去噪已在**阶段 3** 完成。Resolver 执行一次轻量复查（捕获可能的遗漏），然后专注于 AI 结果合并与类型解析。

**处理步骤**：

1. **轻量复查**：再次执行 URL 清洗 + 方法过滤 + 外部 URL + 无斜杠 URL 检查
2. **去重**：同 URL + 同 method 去重，优先保留有业务描述的非模板条目
3. **AI 结果合并**：应用 chunk 中的 `denoise_rules`（5 字段匹配：`sourceFile`、`description`、`snippet`、`url`、`method`）和 `resolutions`，将 AI 解析条目合并到 resolved
4. **语义增强**：注入 `enrichments` 业务描述。匹配策略：先精确 `"METHOD /url"`，再 normalized（`{var}` → `{}`）
5. **参数补全与类型解析**：从 `paramTypes` 重建缺失参数，展开 TS 类型定义（enum/union → values 列表）
6. **Payload 类型展开**：`resolvePayloadFields` 解析 TS 类型定义 + 调用者追踪（`formData.append` / `Object.entries` 模式提取字段）
7. **Payload 变量检测复查**：再次检查 POST/PUT/PATCH 无 payload 的条目，标记 `_variablePayload` — 此阶段标记的条目需回到阶段 4 由 AI 处理

### 阶段 6：CLI 与手册生成

1. **生成手册**：`npx tsx scripts/generate_manual.ts [target_project_path]`
2. **CLI 验证**：`npx tsx scripts/cli.ts <cmd_name> [key=value]`

### 阶段 7：质量验证（必须执行）

手册生成后，必须逐项验证以下规则，确保产出质量：

1. **POST/PUT/PATCH 必有 payload**：所有 `method` 为 `POST`、`PUT`、`PATCH` 的已解析端点，必须包含 `payload` 字段。分类处理：
   
   - **Toggle 操作**（`_source: "toggle-action"`, `_empty: true`）：`api.post(url)` / `api.put(url, {})` / `api.del(url)` 等仅有 URL path + method 决定操作的调用，无需请求体。manual 必须标注"无请求体 — toggle 操作"。
   - **变量传入**（`_source: "traced-variable"`）：AI 已追踪变量构造来源，manual 必须显示变量名和来源（如 `由变量 replyData 传入 (来源: quickreply.js:85)`）。
   - **内联对象**（`_source: "inline-object"`）：scanner 直接捕获的字面量对象，字段直接展开。
   
   **Payload 字段必须展开到最基本程度**：不允许 payload 仅显示 `FormData` 或仅有类型名而无字段。必须通过以下策略逐级展开：
   - 第一优先：TS 类型定义解析（`resolvePayloadFields` — 展开 interface/type alias 字段）
   - 第二兜底：调用者追踪（搜索项目中所有调用该 API 封装函数的文件，从 `formData.append("key", value)` / `Object.entries({...})` 等数据构造模式中提取字段名与类型）
   - 第三兜底：AI 变量追踪（读取源文件中变量赋值的右侧表达式，提取字段名）
   - 验证标准：每个展开的 payload 字段必须有 `type`（非 `any`）和 `description`；对于可推断 enum 值的字段（如 `is_quick` → `"true" | "false"`），应有 `values` 列表。

2. **unresolved 清空**：`command-map.json` 中 `unresolved` 数组应为空 — 所有条目必须经 AI 解析或标记为 denoise/alias 移除。

3. **URL 格式规范**：所有 `url` 不得包含：
   - `[UNRESOLVED]`、`[variable_url]`、`[config_object]` 等占位符
   - `encodeURIComponent()`、`decodeURIComponent()`、`slugify()` 等 JS 函数包装
   - 复合属性访问（`ajaxify.data.uid` → `uid`）
   - 动态段统一使用 `{param}` 语法

4. **description 非空**：每个 resolved 条目的 `description` 必须有业务含义，不得为默认的 `"提交: /path"` / `"获取: /path"` 模板文本。

5. **路径参数必有类型**：URL 含 `{param}` 占位符的端点，`params` 数组不能为空。每个 param 的 `type` 优先使用函数签名中的 TS 类型（如 `Group`、`Step`），再经 resolver 展开为 enum/union 可选值列表（`values: ["web", "ai", ...]`）。无法匹配类型的降级为 `string`。

6. **非 HTTP 方法过滤**：command-map 中不得出现非 HTTP 方法（`ATTR`、`FIND`、`DATA`、`SERIALIZE`、`HOOK` 等）。这些通常是 jQuery 属性读取、Map/Set 操作、钩子系统等误捕获。

7. **外部 API 过滤**：URL 以 `http://` 或 `https://` 开头的为外部第三方 API 调用（如 `fetch('https://api.fontawesome.com', ...)`），不是项目自身后端 API，必须过滤移除。项目自身 API 的 URL 应为相对路径（`/api/...`）。

8. **去噪规则五字段匹配**：denoise 规则匹配 `sourceFile`、`description`、`snippet`、`url`、`method` 五个字段（任意字段匹配即触发）。避免仅匹配 `sourceFile` 导致漏删（如 `components.get()` 仅出现在 snippet 中）。

9. **无变量 payload 标记零残留**：command-map 中不得有 `_variablePayload` 或 `_undetected` 标记残留 — AI 阶段必须全部处理完毕。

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
        "_source": "inline-object",
        "name": { "type": "string", "required": true, "description": "用户名" }
      },
      "description": "获取用户详情",
      "sourceFile": "src/api/user.ts",
      "lineNumber": 42,
      "resolved": true,
      "paramTypes": { "id": "string" }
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

**Payload 分类：**

| `_source` | 含义 | 处理方式 |
|-----------|------|---------|
| `inline-object` | Scanner 捕获的字面量对象 | 字段直接展开 |
| `traced-variable` | AI 追踪到的变量构造 | 显示变量名+来源，展开已知字段 |
| `toggle-action` | 无实际 payload（空对象或无参数） | manual 标注"无请求体" |
| `callback-body` | 回调函数体中的调用（payload 来自外层函数参数） | 追踪参数来源 |

**paramTypes** — 从函数签名提取的参数类型映射（`{ paramName: typeName }`），用于后续 TS 类型展开为 enum/union 值。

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
