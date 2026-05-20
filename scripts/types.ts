// ============================================================
// 第一层扫描输出类型
// ============================================================

/** 确定条目：URL 已从代码中直接提取 */
export interface ResolvedEntry {
  url: string;
  method: string;
  sourceFile: string;
  line: number;
  expression: string;
  typeAnnotations: string[];
  paramsRaw: string[];
  snippet: string;
  imports: Record<string, string>;
  payloadType?: string;           // 请求体参数的 TS 类型名（从函数签名提取）
  payloadInline?: Record<string, any>; // 内联 payload 结构
  paramTypes?: Record<string, string>; // 所有函数参数的类型映射 { paramName: typeName }
}

/** 未解析原因 */
export type UnresolvedReason =
  | 'variable_url'       // URL 是变量/导入的常量，非字面量
  | 'wrapped_call'       // 通过封装层调用（如 this.api.get()）
  | 'template_dynamic'   // 模板字符串中有无法静态解析的变量
  | 'config_object'      // 对象配置模式，但 url 字段是变量
  | 'potential_route'    // 字符串看起来像 API 路径，但上下文不明

/** 可疑条目：标记为需要 AI 精读 */
export interface UnresolvedEntry {
  reason: UnresolvedReason;
  expression: string;
  sourceFile: string;
  line: number;
  imports: Record<string, string>;  // 该文件顶部的 import 映射（localName → sourcePath）
  snippet: string;                  // 周围代码上下文（15 行）
  method: string;                   // 如果可推断 HTTP 方法
  hints: string[];                  // 给 AI 的线索
  payloadType?: string;             // 请求体参数的 TS 类型名（从函数签名提取）
  payloadInline?: Record<string, any>; // 内联 payload 结构
  paramTypes?: Record<string, string>; // 所有函数参数的类型映射 { paramName: typeName }
}

// ============================================================
// 扫描结果
// ============================================================

export interface SymbolTable {
  baseUrl: string;
  constants: Record<string, any>;
  types: Record<string, string>;
  enums: Record<string, string[]>;
}

export interface ScanResult {
  resolved: ResolvedEntry[];
  unresolved: UnresolvedEntry[];
  symbolTable: SymbolTable;
  globalClients: string[];
  stats: {
    filesScanned: number;
    filesFailed: number;
    resolvedCount: number;
    unresolvedCount: number;
  };
}

// ============================================================
// 综合输出类型（供 synthesis/resolver 使用）
// ============================================================

export interface ParamMeta {
  name: string;
  type: string;
  location: 'path' | 'body' | 'query';
  description: string;
  values?: string[];  // enum/union 类型的可选值列表
}

export interface CommandSpec {
  url: string;
  method: string;
  params: ParamMeta[];
  payload?: Record<string, any>;
  description: string;
  sourceFile?: string;
  lineNumber?: number;
  snippet?: string;
  resolved?: boolean;  // true = 已确定, false = 待 AI 解析
  paramTypes?: Record<string, string>;  // 原始扫描参数类型，供 resolver 重新解析
}

export interface ApiMap {
  globalConfig: {
    baseUrl?: string;
    authStrategy?: string;
  };
  resolved: CommandSpec[];
  unresolved: CommandSpec[];
}

// ============================================================
// 兼容旧版（逐步迁移中使用）
// ============================================================

/** @deprecated 使用 ResolvedEntry 替代 */
export interface ApiCallContext {
  file: string;
  line: number;
  endLine?: number;
  expression: string;
  method?: string;
  url?: string;
  imports: Record<string, string>;
  snippet?: string;
  typeAnnotations?: string[];
  paramsRaw?: string[];
}

/** @deprecated 使用 ScanResult 替代 */
export interface ApiSpec {
  method: string;
  url: string;
  headers: Record<string, string>;
  data_schema?: any;
  auth_info?: {
    token_source: string;
    login_endpoint_hint: string;
  };
}
