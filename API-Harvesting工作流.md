# API Harvesting 工作流

整个 pipeline 从目标项目的前端源码出发，经过 5 个阶段产出结构化的后端 API 字典和 CLI 调用工具。

核心设计：**第一层宽匹配尽可能捕获 → 第二层 AI 精读消除误报、补全信息**。

---

## 阶段 1：宽匹配扫描

入口 `workflow.ts`，调用 `integrated_scanner.ts` 执行两遍扫描。

**Pass 1** — 遍历所有源文件，追踪 import 语句，构建全局 HTTP 客户端注册表。识别的客户端包括标准库 `axios`、`fetch`，项目自定义的 `http` 实例，以及二次封装的函数如 `getInfo`、`getRecruitmentById`。

**Pass 2** — 5 条宽匹配规则：

1. **方法名匹配** — `xxx.get()` / `xxx.post()` 全标记，不关心 `xxx` 身份
2. **全局客户端匹配** — Pass 1 登记的已知客户端直接匹配调用
3. **字符串启发式** — 源码中含 `/api/` `/v1/` 等路径前缀的标记为可疑
4. **对象配置模式** — 提取 `{ url: '...', method: '...' }` 结构
5. **直接调用** — `fetch()` / `request()` 裸调用

每条规则命中时同步提取：
- **paramTypes** — 函数签名中所有参数的 TS 类型注解，如 `{ group: "string", rid: "string" }`
- **payloadType** — payload 参数的类型名，如 `FormData`、`UploadTestRequest`
- **payloadInline** — 内联的对象字面量结构

**产出**：URL 可从字面量确定的归入 `resolved`，含变量或经封装层的归入 `unresolved`。两者都保留源文件、行号、代码片段、import 映射。

---

## 阶段 2：语义综合

`synthesis.ts` 将两类条目统一为 `CommandSpec` 结构，写入 `command-map.json`。

- 从 URL 中提取 `{param}` 占位符，匹配 `paramTypes` 确定参数类型
- 为 payload 生成结构标记（`_type` 待后续展开，`_source` 记录数据来源）
- 保留源文件、行号、代码片段、import 映射等上下文

---

## 阶段 2.5：预处理（切块前自动去噪）

**在 prepare_agent_chunks 之前执行**，从 command-map 中剔除 AI 不应浪费时间的噪声条目。这一步是纯算法/正则判断，不依赖源码语义理解。

1. **URL 清洗** — 正则去除 `encodeURIComponent()` / `decodeURIComponent()` / `slugify()` 等 JS 函数包装，简化复合属性访问（`ajaxify.data.uid` → `uid`, `a.b.c` → `c`）
2. **方法标准化** — `DEL` → `DELETE`；移除 `ATTR`、`FIND`、`DATA`、`SERIALIZE`、`HOOK` 等非 HTTP 方法的 jQuery/Map/Set 误报
3. **外部 URL 过滤** — URL 以 `http://` / `https://` 开头的第三方 API 调用直接移除（不是项目自身后端 API）
4. **无斜杠 URL 过滤** — URL 不以 `/` 或 `[` 开头的 GET/DELETE 条目，检查 snippet 中是否为 `components.get()` / `Settings.get()` / `Map.get()` / `URLSearchParams.delete()` / `headers.get()` / `.get(0)` / `.map(...).get()` 等误报
5. **参数重建** — URL 清洗后参数名可能改变，检查 params 与 URL `{param}` 的名称不匹配后重新生成

**效果**：进入 AI 精读的条目已经过算法预筛选，不包含明显的非 API 噪声。

---

## 阶段 3：AI 精读

`prepare_agent_chunks.ts` 将**预处理后**的 unresolved 条目按每块 20 条切分，写入 `resolved_semantics/chunk_X.json`。AI 逐块执行：

- **去噪**：移除需要语义理解的噪声（如 HTTP 客户端框架内部的 `get`/`post` 方法定义、跨文件才能判定的非 API 调用）。去噪规则匹配 `sourceFile`、`description`、`snippet`、`url`、`method` 五个字段
- **别名合并**：如 `getInfo()` 内部调用 `http.get('/user/me')`，关联到 `GET /user/me` 后移除，消除调用链抽象产生的重复
- **模板 URL 清洗**：`/recruitments/${rid}/file/${group.toLocaleLowerCase()}/WrittenTest` → `/recruitments/{rid}/file/{group}/WrittenTest`
- **语义增强**：从源码注释和函数命名推断业务含义，生成中文描述

产出 chunk 文件包含 `denoise_rules`、`resolutions`、`enrichments`。

### Payload 变量追踪（随读随改阶段）

对 scanner 标记了 `_variablePayload` / `_undetected` 的 POST/PUT/PATCH 条目，AI 必须读取源文件追踪变量构造。**禁止**标记为"需人工确认"后跳过。

处理策略：

1. **读取调用行** → 在 `sourceFile` 的 `lineNumber` 附近找到 `api.post/put/patch/del(url, ?)` 调用
2. **判断第二参数**：
   - 无第二参数（`api.put(url)`）/ 空对象（`api.put(url, {})`）→ 标记为 **toggle 操作**（`_source: "toggle-action"`, `_empty: true`）
   - 变量引用（`api.put(url, userData)`）→ 向上追踪变量赋值右侧表达式
3. **提取字段** — 对赋值表达式中的对象字面量，提取 key 名和值类型
4. **序列化兜底** — 如果来源是 `form.serializeObject()` / `form.serializeArray()`，标注 `_serialized`，字段由表单动态定义

产出：直接写入 command-map（或 chunk resolutions），替换掉 `_variablePayload` / `_undetected` 标记。

---

## 阶段 4：Resolver 合并

`resolver.ts` 在 AI 精读之后运行，按六个步骤执行。

> 注意：URL 清洗、方法标准化、外部 URL 过滤、无斜杠 URL 过滤等算法去噪已在**阶段 2.5** 完成。Resolver 仅做一次轻量复查（确保无遗漏），然后专注于 AI 结果合并与类型解析。

### 4.1 轻量复查

对 command-map 做最终一遍算法过滤（URL 清洗 + 方法过滤 + 外部 URL + 无斜杠 URL），捕获阶段 2.5 可能遗漏的少数条目。

### 4.2 去重

同 URL + 同 method 去重，优先保留有业务描述的非模板条目。

### 4.3 AI 结果合并

应用 chunk 文件中的 `denoise_rules` 和 `resolutions`，将 AI 解析后的条目合并到 resolved。

**去噪匹配覆盖 5 个字段**：`sourceFile`、`description`、`snippet`、`url`、`method`。典型 false positive 如 `components.get()` — pattern 只匹配 `sourceFile` 会漏删，因为该模式只出现在 `snippet` 中。

**语义增强**：注入 `enrichments` 中的业务描述。匹配策略为两级：先精确匹配 `"METHOD /url"`，再 normalized 匹配（`{var}` → `{}` 替换后匹配）。

### 4.4 路径参数补全

对所有 resolved 条目，从 URL 提取 `{param}` 占位符，与已有 `params` 比较数量和名称。如果缺失或数量不匹配（AI 可能修改了 URL 结构），从 `paramTypes` 原始数据恢复类型后重新生成。

### 4.5 参数类型解析

**类型重置**：如果 param 的类型是之前运行残留的 `enum` 或 `union`，从原始 `paramTypes` 恢复到基础类型，确保每次都能用最新逻辑重新解析。

**两轮解析**：

- **直接解析**：param 类型为首字母大写的 TS 类型名（如 `Group`），调用 `resolveParamTypeDef` 在项目中搜索定义，展开为 enum 值列表或 union 字面量
- **名称推断**：param 类型为基础类型（`string`/`number`/`boolean`）时，将参数名首字母大写后搜索同名类型。例如参数 `group: string` → 搜索 `Group` → 展开 enum 值

**`resolveParamTypeDef` 搜索策略**：

先搜 `src/constants/`、`src/config/`、`src/types/` 目录，再泛搜 `src/` 下所有 `.ts` 文件。文件内部 traverse 优先级：

1. `VariableDeclaration`（const 对象/数组，其 key 通常是 API 实际使用的值，如小写 `web` 而非大写 `Web`）
2. `TSEnumDeclaration`
3. `TSTypeAliasDeclaration`（union type，如 `"team" | "group"`）

支持 `as const` 包装的数组（如 `RANK = ["暂无", "10%", ...] as const`）。

### 4.6 Payload 类型定义解析

对 payload 中带 `_type` 标记的条目，调用 `resolvePayloadFields` 跨文件追踪 import，找到 interface / type alias 定义，提取字段结构（属性名、TS 类型、是否可选）。支持 `Partial<X>` 等包装类型的递归展开。

### 4.7 Payload 通用调用者追踪

对 TS 类型解析失败的类型（如 `FormData` 无类型定义）的**通用兜底**：

1. **提取导出名** — 从源文件找到被导出的函数名（如 `signUpRecruitment`）
2. **搜索调用者** — 在项目中搜索所有引用该函数名的文件
3. **提取字段** — 在调用者文件中识别数据构造模式：
   - 直接 append：`formData.append("recruitment_id", value)` — key 是字符串字面量
   - 循环 append：`formData.append(key, value)` 位于 `for (const [key, value] of Object.entries({...}))` 循环体 — 回溯循环声明提取 key 集合
   - 同一文件多个循环使用相同变量名时，自动合并 key 集合

4. **字段类型推断** — 对每个提取到的字段，执行与路径参数相同的名称推断。例如 payload 中的 `group` → 搜索 `Group` → 展开为 enum；`rank` → 搜索 `RANK` → 展开数组值；`grade` → 搜索 `GRADE` → 展开数组值

---

## 阶段 5：输出

- `generate_manual.ts` → Markdown 格式 API 手册。Payload 按来源分类显示：
  - **inline-object** — 展开字段名、类型、必填/可选、描述
  - **traced-variable** — 显示变量名和追踪来源（如 `由变量 replyData 传入 (来源: quickreply.js:85)`），展开已知字段
  - **toggle-action** — 标注"无请求体 — toggle 操作，由 URL + method 确定行为"，附追踪注解
  - 所有参数类型解析为 enum/union 时显示完整可选值列表
- `cli.ts` → 交互式命令行工具，支持 `--list` 列出所有命令、`--help` 查看帮助、按参数调用

---

## 一条数据的完整流转

### 路径参数 enum 展开

以 `group` 参数为例，展示从源码到手册的全路径：

```
源码:
export const getWrittenTest = (rid: string, group: string) =>
  http.getRaw(`/recruitments/${rid}/file/${group.toLocaleLowerCase()}/WrittenTest`)

Scanner
  → paramTypes: { rid: "string", group: "string" }

Synthesis
  → url: "/recruitments/{rid}/file/{group.toLocaleLowerCase()}/WrittenTest"
  → params: [{name:"rid", type:"string"}]  ← group 因模板表达式未能识别

预处理 (阶段 2.5)
  → AI 精读阶段处理 URL 清洗

AI 精读
  → resolved_url: "/recruitments/{rid}/file/{group}/WrittenTest"

Resolver
  → 参数补全: group 加入 params
  → 名称推断: "group" → 搜索 "Group"
  → 找到 const Group = { web: GROUP.WEB, lab: GROUP.LAB, ... }
  → param.type = "enum"
  → param.values = ["web", "lab", "ai", "game", "pm", "android", "ios", "design", "mobile", "blockchain"]

Manual
  → `group` (enum — 可选值: web | lab | ai | game | pm | android | ios | design | mobile | blockchain)
```

### 算法去噪

以外部 API 误捕获为例，展示预处理如何过滤噪声：

```
源码 (iconSelect.js:407):
const request = await fetch('https://api.fontawesome.com', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ query: `query { search(...) }` })
})

Scanner
  → url: "https://api.fontawesome.com"
  → method: "GET"  ← 字符串启发式匹配到 /api/ 片段

预处理 (阶段 2.5) — 外部 URL 过滤
  → url 以 https:// 开头 → 不是项目自身 API → 移除

结果：AI 永远看不到这个条目，不会浪费精力
```

### Payload 变量追踪

以 toggle 操作和变量 payload 为例：

```
场景 A — toggle 操作 (groups/details.js:327):
api.post(`/groups/${slug}/invites/${uid}`)  ← 无第二参数

AI 读取源码 → 确认无 payload → 标记:
{ _source: "toggle-action", _empty: true,
  description: "api.post(url) — 无第二参数，send invite" }

Manual → "无请求体 — toggle 操作，由 URL + method 确定行为"

---

场景 B — 变量 payload (quickreply.js:85-101):
const replyData = { tid: ajaxify.data.tid, content: replyMsg, ...opts.body };
api.post(`/topics/${tid}`, replyData);

AI 读取源码 → 追踪 replyData 赋值 → 提取字段:
{ _source: "traced-variable", _variableName: "replyData",
  tid: { type: "number", required: true, description: "主题 ID" },
  content: { type: "string", required: true, description: "回复内容" },
  ... }

Manual → "由变量 replyData 传入" + 展开的字段列表
```

## Payload 展开示例

`POST /applications/` 的 FormData 在调用者中通过两种模式构建字段，最终全部展开：

```
调用者源码 (applicationActions.ts):
  formData.append("recruitment_id", $recruitment.uid)       ← 直接 append
  formData.append("resume", resume)                         ← 直接 append
  for (const [key, value] of Object.entries({               ← 循环 append
      rank, major, qq_account, institute, group,
      grade, intro, referrer, is_quick
  })) {
      formData.append(key, String(value))
  }

Resolver 提取 → 11 个字段
  → group: enum (web | lab | ai | game | pm | android | ios | design | mobile | blockchain)
  → rank:  enum (暂无 | 10% | 25% | 50% | 100%)
  → grade: enum (大一 | 大二 | 大三 | 大四 | 研究生)
  → is_quick: string (true/false 值来自三元表达式，暂不可静态推断)
  → 其余 7 个字段: string
```
