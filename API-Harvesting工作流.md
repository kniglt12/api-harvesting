# API Harvesting 工作流

整个 pipeline 从目标项目的前端源码出发，经过 6 个阶段产出结构化的后端 API 字典和 CLI 调用工具。

核心设计：**第一层宽匹配尽可能捕获 → 预处理自动剔除噪声 → 第二层 AI 精读消歧义、补全信息**。

---

## 阶段 1：宽匹配扫描

入口 `workflow.ts`，依次执行 scanner 和 synthesis，一次性产出 `command-map.json`。

### Pass 1 — 构建客户端注册表

遍历所有源文件，追踪 import 语句，构建全局 HTTP 客户端注册表。识别的客户端包括标准库 `axios`、`fetch`，项目自定义的 `http` 实例，以及二次封装的函数如 `getInfo`、`getRecruitmentById`。

### Pass 2 — 5 条宽匹配规则

1. **方法名匹配** — `xxx.get()` / `xxx.post()` 全标记，不关心 `xxx` 身份
2. **全局客户端匹配** — Pass 1 登记的已知客户端直接匹配调用
3. **字符串启发式** — 源码中含 `/api/` `/v1/` 等路径前缀的标记为可疑
4. **对象配置模式** — 提取 `{ url: '...', method: '...' }` 结构
5. **直接调用** — `fetch()` / `request()` 裸调用

每条规则命中时同步提取：
- **paramTypes** — 函数签名中所有参数的 TS 类型注解，如 `{ group: "string", rid: "string" }`
- **payloadType** — payload 参数的类型名，如 `FormData`、`UploadTestRequest`
- **payloadInline** — 内联的对象字面量结构

### Synthesis（内部自动执行）

`workflow.ts` 在扫描完成后自动调用 `synthesis.ts`，将两类条目统一为 `CommandSpec` 结构：

- 从 URL 中提取 `{param}` 占位符，匹配 `paramTypes` 确定参数类型
- 为 payload 生成结构标记（`_type` 待后续展开，`_source` 记录数据来源）
- 保留源文件、行号、代码片段、import 映射等上下文

URL 可从字面量确定的归入 `resolved`，含变量或经封装层的归入 `unresolved`。

**产出：**
- `audit-results/scan-resolved.json` — 确定条目
- `audit-results/scan-unresolved.json` — 可疑条目
- `audit-results/recon-report.json` — 符号表与环境变量
- `audit-results/command-map.json` — 综合命令映射
- `audit-results/variable-collection.json` — 类型定义集合

---

## 阶段 2：预处理 & 算法去噪

**在 `prepare_agent_chunks.ts` 切块之前执行**，用纯算法/正则手段剔除明显噪声，减少 AI 浪费。

此阶段全部由 `resolver.ts` 的预处理逻辑完成，不依赖源码语义理解。处理 command-map.json 中 resolved 和 unresolved 的所有条目：

1. **URL 清洗** — 正则去除 `encodeURIComponent()` / `decodeURIComponent()` / `slugify()` 等 JS 函数包装，简化复合属性访问（`ajaxify.data.uid` → `uid`, `a.b.c` → `c`）
2. **方法标准化** — `DEL` → `DELETE`；移除 `ATTR`、`FIND`、`DATA`、`SERIALIZE`、`HOOK` 等非 HTTP 方法的 jQuery/Map/Set 误报
3. **外部 URL 过滤** — URL 以 `http://` 或 `https://` 开头的第三方 API 调用直接移除（如 `fetch('https://api.fontawesome.com')`），不是项目自身后端 API
4. **无斜杠 URL 过滤** — URL 不以 `/` 或 `[` 开头的 GET/DELETE 条目，检查 snippet 中是否为 `components.get()` / `Settings.get()` / `Map.get()` / `URLSearchParams.delete()` / `headers.get()` / `.get(0)` / `.map(...).get()` 等误报
5. **参数重建** — URL 清洗后参数名可能改变（如 `ajaxify.data.uid` → `uid`），检查 params 名称不匹配后重新生成
6. **Payload 变量检测** — POST/PUT/PATCH 无 payload 的条目，从 snippet 正则提取变量名（`api.put(url, varName)`），标记 `_variablePayload` 供 AI 阶段追踪

**效果**：以 NodeBB 为例，阶段 1 产出 ~180 条目，预处理自动筛除 ~15 条（外部 URL、非 HTTP 方法、Map.get/DOM 访问等），AI 只需处理剩余的 ~165 条。

---

## 阶段 3：AI 精读

对预处理后仍无法静态确定的条目做精确解析。

### 数据切分

`prepare_agent_chunks.ts` 将 unresolved 条目按每块 20 条切分，写入 `audit-results/resolved_semantics/chunk_X.json`。

### 随读随改规则

**每读完一个 chunk 必须立即完成分析并写回**，再读下一个 chunk。各 chunk 之间相互独立，不得等所有 chunk 读完再批量处理：

- 每个 chunk 的分析不会被后续 chunk 的噪声干扰
- 写入的文件可随时被 resolver 增量消费
- 长会话压缩时不会丢失已完成的分析结果

### 三个产出维度

**`denoise_rules`** — 需要语义理解的去噪（HTTP 客户端框架内部方法定义、跨文件才能判定的非 API 调用）。匹配覆盖 `sourceFile`、`description`、`snippet`、`url`、`method` 五个字段：

```json
{ "action": "remove", "pattern": "src/requests/http.ts", "target": "both" }
```

**`resolutions`** — 逐条目解析，四种方式：

| 方式 | 适用场景 | 示例 |
|------|---------|------|
| 直接解析 | 追踪变量后 URL 可确定 | `resolved_url: "/recruitments/{rid}"` |
| 别名合并 | 封装函数内部调已知接口 | `alias_to: "GET /user/me"` |
| 一对多拆分 | 动态 dispatch 拆为多个接口 | `splits: [{url, method}, ...]` |
| Payload 变量追踪 | `_variablePayload` 标记的条目 | 见下方 |

**`enrichments`** — 按 URL 精确匹配注入业务描述（先精确匹配 `"METHOD /url"`，再 normalized 匹配 `{var}` → `{}`）：

```json
"/recruitments/{rid}": { "description": "按招募 ID 获取招募详情" }
```

### Payload 变量追踪（随读随改）

对 `_variablePayload` / `_undetected` 标记的条目，AI 必须读取源文件追踪变量构造。**禁止**标记为"需人工确认"后跳过。

处理策略：

1. 在 `sourceFile` 的 `lineNumber` 附近找到调用行
2. 判断第二参数：
   - 无第二参数 / 空对象 `{}` → **toggle 操作**（`_source: "toggle-action"`, `_empty: true`）
   - 变量引用（`api.put(url, userData)`）→ 向上追踪变量赋值右侧表达式
3. 提取对象字面量字段名和值类型
4. 序列化表单（`form.serializeObject()`）→ 标注 `_serialized` 来源，字段由表单动态定义

---

## 阶段 4：Resolver 合并

运行 `npx tsx scripts/resolver.ts [target_project_path]`。

> 算法去噪已在阶段 2 完成。Resolver 做一次轻量复查后，专注于 AI 结果合并与类型解析。

### 处理步骤

**4.1 轻量复查** — 再次执行 URL 清洗 + 方法过滤 + 外部 URL + 无斜杠 URL 检查，捕获阶段 2 可能遗漏的条目。

**4.2 去重** — 同 URL + 同 method 去重，优先保留有业务描述的非模板条目。

**4.3 AI 结果合并** — 应用 chunk 中的 `denoise_rules`（5 字段匹配）和 `resolutions`，注入 `enrichments` 业务描述。

**4.4 路径参数补全** — 从 URL 提取 `{param}` 占位符，与已有 `params` 比较数量和名称。缺失或名称不匹配时从 `paramTypes` 恢复类型后重新生成。

**4.5 参数类型解析** — 两轮展开：

- **直接解析**：param 类型为首字母大写的 TS 类型名（如 `Group`），调用 `resolveParamTypeDef` 搜索项目中的定义
- **名称推断**：param 类型为基础类型时，将参数名首字母大写后搜索同名类型。例如 `group: string` → 搜索 `Group` → 展开 enum 值

`resolveParamTypeDef` 搜索优先级：`src/constants/` → `src/config/` → `src/types/` → 泛搜 `src/`。文件内部 traverse 优先 `VariableDeclaration`（const 对象/数组），其次 `TSEnumDeclaration`、`TSTypeAliasDeclaration`。支持 `as const` 包装的数组。

**4.6 Payload 类型定义解析** — 对带 `_type` 标记的条目，调用 `resolvePayloadFields` 跨文件追踪 import，找到 interface / type alias 定义，提取字段结构。支持 `Partial<X>` 等包装类型的递归展开。

**4.7 Payload 调用者追踪** — TS 类型解析失败时的通用兜底（如 `FormData` 无类型定义）：

1. 从源文件找到被导出的函数名
2. 搜索项目中所有引用该函数名的文件
3. 在调用者文件中识别数据构造模式：
   - 直接 append：`formData.append("recruitment_id", value)`
   - 循环 append：`formData.append(key, value)` 位于 `for (const [key, value] of Object.entries({...}))` 循环体，回溯提取 key 集合
4. 对每个字段执行与路径参数相同的名称推断（如 `group` → 搜索 `Group` → 展开 enum）

**4.8 Payload 变量检测复查** — 再次检查 POST/PUT/PATCH 无 payload 的条目，标记 `_variablePayload`。此阶段标记的条目需回到阶段 3 由 AI 处理。

---

## 阶段 5：CLI 与手册生成

- `generate_manual.ts` → Markdown 格式 API 手册。Payload 按来源分类显示：
  - **inline-object** — 展开字段名、类型、必填/可选、描述
  - **traced-variable** — 显示变量名和追踪来源，展开已知字段
  - **toggle-action** — 标注"无请求体 — toggle 操作"，附追踪注解
  - 所有参数类型解析为 enum/union 时显示完整可选值列表
- `cli.ts` → 交互式命令行工具，支持 `--list` 列出所有命令、`--help` 查看帮助、按参数调用

---

## 阶段 6：质量验证

手册生成后必须逐项验证，共 9 条规则：

1. **POST/PUT/PATCH 必有 payload** — 按 `_source` 分类处理：toggle 操作标注无请求体、变量传入展示追踪来源、内联对象展开字段。Payload 字段必须展开到最基本程度（三级兜底：TS 类型定义 → 调用者追踪 → AI 变量追踪）
2. **unresolved 清空** — `command-map.json` 中 `unresolved` 数组为空
3. **URL 格式规范** — 无占位符、无 JS 函数包装、无复合属性访问，动态段统一 `{param}`
4. **description 非空** — 有业务含义，非 `"获取: /path"` 模板
5. **路径参数必有类型** — params 不为空，enum/union 有 values 列表
6. **非 HTTP 方法过滤** — 无 `ATTR`/`FIND`/`DATA` 等 jQuery/Map/Set 误报
7. **外部 API 过滤** — 无 `http://` / `https://` 开头的第三方调用
8. **去噪规则五字段匹配** — 覆盖 sourceFile/description/snippet/url/method
9. **无变量 payload 标记零残留** — 无 `_variablePayload` 或 `_undetected` 标记

---

## 数据流转示例

### 路径参数 enum 展开

```
源码:
export const getWrittenTest = (rid: string, group: string) =>
  http.getRaw(`/recruitments/${rid}/file/${group.toLocaleLowerCase()}/WrittenTest`)

阶段 1: Scanner → paramTypes: { rid: "string", group: "string" }
阶段 1: Synthesis → url: "/recruitments/{rid}/file/{group.toLocaleLowerCase()}/WrittenTest"
                   params: [{name:"rid", type:"string"}]  ← group 因模板表达式未能识别

阶段 2: 预处理 → 无需处理（此条目 URL 格式正常）

阶段 3: AI 精读 → resolved_url: "/recruitments/{rid}/file/{group}/WrittenTest"

阶段 4: Resolver → 参数补全: group 加入 params
                 → 名称推断: "group" → 搜索 "Group"
                 → 找到 const Group = { web, lab, ai, game, pm, ... }
                 → param.type = "enum"
                 → param.values = ["web", "lab", "ai", "game", "pm", "android", "ios", "design", "mobile", "blockchain"]

阶段 5: Manual → `group` (enum — web | lab | ai | game | pm | android | ios | design | mobile | blockchain)
```

### 算法去噪

```
源码 (iconSelect.js:407):
const request = await fetch('https://api.fontawesome.com', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ query: `query { search(...) }` })
})

阶段 1: Scanner → url: "https://api.fontawesome.com", method: "GET"

阶段 2: 预处理 → url 以 https:// 开头 → 不是项目自身 API → 移除

结果：阶段 3 AI 永远看不到这个条目
```

### Payload 变量追踪

```
场景 A — toggle 操作 (groups/details.js:327):
api.post(`/groups/${slug}/invites/${uid}`)  ← 无第二参数

阶段 2: 预处理 → 检测到 POST 无 payload → 标记 _undetected

阶段 3: AI 读取源码 → 确认无 payload → 标记:
        { _source: "toggle-action", _empty: true,
          description: "api.post(url) — 无第二参数，send invite" }

阶段 5: Manual → "无请求体 — toggle 操作，由 URL + method 确定行为"

---

场景 B — 变量 payload (quickreply.js:85-101):
const replyData = { tid: ajaxify.data.tid, content: replyMsg, toMid, ...opts.body };
api.post(`/topics/${tid}`, replyData);

阶段 2: 预处理 → 检测到 POST payload 是变量 → 标记 _variablePayload: "replyData"

阶段 3: AI 读取源码 → 追踪 replyData 赋值 → 提取字段:
        tid: number, content: string, toMid: number?, handle: any?

阶段 5: Manual → "由变量 replyData 传入" + tid/content/toMid/handle 字段列表
```
