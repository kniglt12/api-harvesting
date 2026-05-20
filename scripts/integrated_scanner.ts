import * as fs from 'fs/promises';
import * as path from 'path';
import { glob } from 'glob';
import { parse } from '@babel/parser';
import _traverse from '@babel/traverse';
import { ResolvedEntry, UnresolvedEntry, UnresolvedReason, ScanResult, SymbolTable } from './types';

const traverse = (typeof _traverse === 'function' ? _traverse : (_traverse as any).default) as typeof _traverse;

// 非 HTTP 对象黑名单（对其 .get() .post() 调用不标记）
const NON_HTTP_OBJECTS = new Set([
  'Map', 'Set', 'Array', 'String', 'Object', 'Number', 'Date', 'Promise',
  'RegExp', 'WeakMap', 'WeakSet', 'JSON', 'Math', 'Reflect', 'Intl',
  'console', 'Error', 'document', 'window', 'navigator', 'localStorage',
  'sessionStorage', 'history', 'location', 'URL', 'URLSearchParams',
  'FormData', 'Blob', 'File', 'Headers', 'Request', 'Response',
  'AbortController', 'AbortSignal', 'TextDecoder', 'TextEncoder',
]);

// HTTP 方法关键词
const HTTP_METHODS = ['get', 'post', 'put', 'delete', 'patch', 'head', 'options'];

// URL 路径启发式模式
const URL_PATH_PATTERNS = [/^\/api\//, /^\/v\d+\//, /^\/rest\//, /^\/graphql/];

/**
 * 两层架构扫描器
 * 第一层：宽匹配 — 宁可多报不可漏报
 * Pass 1：构建全局客户端注册表 + 每个文件的 import 映射 + 符号表
 * Pass 2：用 5 条规则匹配所有 API 调用，分类为 resolved / unresolved
 */
export async function performIntegratedScan(projectPath: string): Promise<ScanResult> {
  const files = await glob('**/*.{js,ts,jsx,tsx,vue,svelte}', {
    cwd: projectPath,
    ignore: ['**/node_modules/**', '**/dist/**', '**/build/**', '**/audit-results/**'],
  });

  // ============================================================
  // PASS 1: 构建全局客户端注册表 + 符号表 + 文件 import 映射
  // ============================================================
  const globalClients = new Set<string>(['axios', 'fetch']);
  const symbolTable: SymbolTable = { baseUrl: '', constants: {}, types: {}, enums: {} };
  const fileImports = new Map<string, Record<string, string>>();
  const fileCache = new Map<string, string>();

  console.log(`  Pass 1: Building global client registry (${files.length} files)...`);

  for (const file of files) {
    const fullPath = path.join(projectPath, file);
    try {
      let code = await fs.readFile(fullPath, 'utf-8');
      let codeToParse = code;

      if (file.endsWith('.vue') || file.endsWith('.svelte')) {
        const scriptMatches = Array.from(code.matchAll(/<script\b[^>]*>([\s\S]*?)<\/script>/g));
        codeToParse = scriptMatches.map(m => m[1]).join('\n');
      }

      if (!codeToParse.trim()) continue;

      fileCache.set(file, code);

      const ast = parse(codeToParse, {
        sourceType: 'module',
        plugins: ['typescript', 'jsx'],
        errorRecovery: true,
      });

      const imports: Record<string, string> = {};

      traverse(ast, {
        ImportDeclaration(p) {
          const source = p.node.source.value;
          p.node.specifiers.forEach(s => {
            imports[s.local.name] = source;

            // 修复 2: 过滤类型名 — 大写开头的通常是 TS 类型/接口
            if (/api|request|client|http|service|fetch|axios/i.test(source)) {
              const name = s.local.name;
              if (!/^(?:[A-Z]|I[A-Z])/.test(name) ||
                  /^(axios|fetch|request|api|http|ajax)$/i.test(name)) {
                globalClients.add(name);
              }
            }
          });
        },

        TSEnumDeclaration(p) {
          const enumName = p.node.id.name;
          const enumValues = p.node.members.map(m =>
            m.id.type === 'Identifier' ? m.id.name : (m.id as any).value
          );
          symbolTable.enums[enumName] = enumValues;
        },

        TSInterfaceDeclaration(p) {
          symbolTable.types[p.node.id.name] = `Defined in ${file}`;
        },

        TSTypeAliasDeclaration(p) {
          symbolTable.types[p.node.id.name] = `Defined in ${file}`;
        },

        VariableDeclarator(p) {
          if (p.node.id.type === 'Identifier') {
            const name = p.node.id.name;
            // 环境变量 / BASE_URL 类常量
            if (/BASE_URL|DOMAIN|ENDPOINT|API_ROOT/i.test(name) && p.node.init?.type === 'StringLiteral') {
              symbolTable.constants[name] = p.node.init.value;
              if (!symbolTable.baseUrl && p.node.init.value.startsWith('http')) {
                symbolTable.baseUrl = p.node.init.value;
              }
            }

            // axios.create() / createApi() / createClient() → 注册为客户端
            if (p.node.init?.type === 'CallExpression') {
              const callee = p.node.init.callee;
              if (
                (callee.type === 'MemberExpression' &&
                  callee.object.type === 'Identifier' &&
                  callee.object.name === 'axios' &&
                  callee.property.type === 'Identifier' &&
                  callee.property.name === 'create') ||
                (callee.type === 'Identifier' &&
                  /createClient|createApi|createService/i.test(callee.name))
              ) {
                globalClients.add(name);
              }
            }
          }
        },
      });

      fileImports.set(file, imports);

      // Regex 补充收集环境变量
      const envMatches = code.matchAll(
        /(?:VITE_|PROCESS\.ENV\.)(\w*(?:URL|DOMAIN|ENDPOINT|API)\w*)\s*[=:]\s*['"`]?([^'"\s]+)['"`]?/gi
      );
      for (const match of envMatches) {
        symbolTable.constants[match[1]] = match[2];
        if (!symbolTable.baseUrl && match[2].startsWith('http')) symbolTable.baseUrl = match[2];
      }
    } catch {
      // 解析失败的文件在 Pass 2 中记录
    }
  }

  console.log(`  Global clients: ${Array.from(globalClients).join(', ')}`);

  // ============================================================
  // PASS 2: 宽匹配 — 应用 5 条规则
  // ============================================================
  const resolved: ResolvedEntry[] = [];
  const unresolved: UnresolvedEntry[] = [];
  let filesFailed = 0;

  // 修复 1: 调用点去重 (sourceFile + line + expression)
  const seen = new Set<string>();

  console.log(`  Pass 2: Wide matching (5 rules)...`);

  for (const file of files) {
    const code = fileCache.get(file);
    if (!code) continue;

    try {
      let codeToParse = code;
      if (file.endsWith('.vue') || file.endsWith('.svelte')) {
        const scriptMatches = Array.from(code.matchAll(/<script\b[^>]*>([\s\S]*?)<\/script>/g));
        codeToParse = scriptMatches.map(m => m[1]).join('\n');
      }
      if (!codeToParse.trim()) continue;

      const ast = parse(codeToParse, {
        sourceType: 'module',
        plugins: ['typescript', 'jsx'],
        errorRecovery: true,
      });

      const imports = fileImports.get(file) || {};
      const lines = codeToParse.split('\n');
      const codeSlice = (start: number, end: number) => codeToParse.slice(start, end);

      // 去重辅助
      const tryAdd = (entry: ResolvedEntry | UnresolvedEntry) => {
        const key = `${entry.sourceFile}:${entry.line}:${entry.expression.slice(0, 80)}`;
        if (seen.has(key)) return;
        seen.add(key);
        if ('url' in entry && (entry as ResolvedEntry).url) {
          resolved.push(entry as ResolvedEntry);
        } else {
          unresolved.push(entry as UnresolvedEntry);
        }
      };

      traverse(ast, {
        CallExpression(p) {
          const callee = p.node.callee;
          const line = p.node.loc!.start.line;

          // ---- 规则 1: HTTP 方法名宽匹配 ----
          if (
            callee.type === 'MemberExpression' &&
            callee.property.type === 'Identifier' &&
            HTTP_METHODS.includes(callee.property.name)
          ) {
            const objName =
              callee.object.type === 'Identifier'
                ? callee.object.name
                : callee.object.type === 'MemberExpression' && callee.object.property.type === 'Identifier'
                  ? callee.object.property.name
                  : '';

            // 排除已知非 HTTP 对象
            if (!NON_HTTP_OBJECTS.has(objName)) {
              const method = callee.property.name.toUpperCase();
              const args = p.node.arguments;
              const paramsRaw = args.map((a: any) => codeSlice(a.start!, a.end!));

              const { url, isResolved, unresolvedReason } = extractUrl(
                args[0], codeSlice, method, imports
              );

              const { payloadType, payloadInline } = extractPayloadFromSecondArg(args, p, codeSlice);
              const paramTypes = extractAllParamTypes(p, codeSlice, codeToParse);

              if (url || !isResolved) {
                const entry = buildEntry(
                  isResolved, url, method, file, line,
                  codeSlice(p.node.start!, p.node.end!), imports, codeToParse,
                  paramsRaw, p.node, unresolvedReason, ['HTTP method call on object: ' + (objName || 'unknown')],
                  payloadType, payloadInline, paramTypes
                );
                if (isResolved) tryAdd(entry as ResolvedEntry);
                else tryAdd(entry as UnresolvedEntry);
              }
            }
          }

          // ---- 规则 2: 全局客户端表匹配 ----
          if (
            (callee.type === 'MemberExpression' &&
              callee.object.type === 'Identifier' &&
              globalClients.has(callee.object.name)) ||
            (callee.type === 'Identifier' && globalClients.has(callee.name))
          ) {
            let method = 'GET';
            let methodDetermined = false;

            if (callee.type === 'MemberExpression' && callee.property.type === 'Identifier') {
              const propName = callee.property.name.toLowerCase();
              for (const m of HTTP_METHODS) {
                if (propName.includes(m)) { method = m.toUpperCase(); methodDetermined = true; break; }
              }
              if (!methodDetermined) method = callee.property.name.toUpperCase();
            }

            const args = p.node.arguments;
            const paramsRaw = args.map((a: any) => codeSlice(a.start!, a.end!));

            let url = '';
            let isResolved = false;
            let unresolvedReason: UnresolvedReason = 'variable_url';
            let skip = false;
            let payloadType: string | undefined;
            let payloadInline: Record<string, any> | null = null;
            let paramTypes: Record<string, string> | undefined;

            if (args.length > 0) {
              const firstArg = args[0];
              if (firstArg.type === 'StringLiteral') {
                url = firstArg.value;
                isResolved = true;
              } else if (firstArg.type === 'TemplateLiteral') {
                const parts = extractTemplateLiteral(firstArg, codeSlice);
                url = parts.url;
                isResolved = parts.isResolved;
                if (!isResolved) unresolvedReason = 'template_dynamic';
              } else if (firstArg.type === 'ObjectExpression') {
                const extracted = extractObjectConfig(firstArg, codeSlice);
                if (!extracted.hasUrl) {
                  skip = true;
                } else {
                  url = extracted.url;
                  if (extracted.method) method = extracted.method;
                  isResolved = extracted.urlIsLiteral;
                  if (!isResolved) unresolvedReason = 'config_object';
                  const pl = extractPayloadFromObjectConfig(extracted, p, codeSlice);
                  payloadType = pl.payloadType;
                  payloadInline = pl.payloadInline;
                }
              } else {
                url = `[UNRESOLVED: ${codeSlice(firstArg.start!, firstArg.end!)}]`;
                isResolved = false;
                unresolvedReason = 'variable_url';
              }

              // SDK 风格 (method(path, data))
              if (!payloadType && !payloadInline) {
                const pl = extractPayloadFromSecondArg(args, p, codeSlice);
                payloadType = pl.payloadType;
                payloadInline = pl.payloadInline;
              }
            }

            paramTypes = extractAllParamTypes(p, codeSlice, codeToParse);

            if (!skip && (url || !isResolved)) {
              const entry = buildEntry(
                isResolved, url, method, file, line,
                codeSlice(p.node.start!, p.node.end!), imports, codeToParse,
                paramsRaw, p.node, unresolvedReason,
                [callee.type === 'Identifier' ? `Direct call: ${callee.name}` : `Client: ${callee.object.type === 'Identifier' ? callee.object.name : 'unknown'}`],
                payloadType, payloadInline, paramTypes
              );
              if (isResolved) tryAdd(entry);
              else tryAdd(entry);
            }
          }

          // ---- 规则 4: 对象配置模式 ({ url: '...', method: '...' }) ----
          if (callee.type === 'Identifier') {
            const calleeName = callee.name;
            const args = p.node.arguments;
            if (args.length > 0 && args[0].type === 'ObjectExpression') {
              // 修复 4: 必须显式包含 url 属性才触发
              let hasUrl = false;
              args[0].properties.forEach((prop: any) => {
                if (prop.type === 'ObjectProperty' && prop.key.type === 'Identifier' &&
                  prop.key.name === 'url') {
                  hasUrl = true;
                }
              });
              if (hasUrl) {
                const extracted = extractObjectConfig(args[0], codeSlice);
                const method = extracted.method || 'GET';
                const isResolved = extracted.urlIsLiteral;
                const paramsRaw: string[] = [];
                const pl = extractPayloadFromObjectConfig(extracted, p, codeSlice);
                const paramTypes = extractAllParamTypes(p, codeSlice, codeToParse);

                const entry = buildEntry(
                  isResolved, extracted.url, method, file, line,
                  codeSlice(p.node.start!, p.node.end!), imports, codeToParse,
                  paramsRaw, p.node, isResolved ? undefined : 'config_object',
                  [`Config object call: ${calleeName}({ url, method })`],
                  pl.payloadType, pl.payloadInline, paramTypes
                );
                if (isResolved) tryAdd(entry);
                else tryAdd(entry);
              }
            }
          }

          // ---- 规则 5: fetch / request / api 直接调用 ----
          if (callee.type === 'Identifier') {
            const calleeName = callee.name;
            if (/^(fetch|request|api|http|ajax)$/i.test(calleeName)) {
              const args = p.node.arguments;
              const paramsRaw = args.map((a: any) => codeSlice(a.start!, a.end!));
              let method = 'GET';
              let url = '';
              let isResolved = false;
              let unresolvedReason: UnresolvedReason = 'variable_url';
              let skip = false;
              let payloadType: string | undefined;
              let payloadInline: Record<string, any> | null = null;
              let paramTypes: Record<string, string> | undefined;

              if (args.length > 0) {
                if (args[0].type === 'StringLiteral') {
                  url = args[0].value;
                  isResolved = true;
                } else if (args[0].type === 'TemplateLiteral') {
                  const parts = extractTemplateLiteral(args[0], codeSlice);
                  url = parts.url;
                  isResolved = parts.isResolved;
                  if (!isResolved) unresolvedReason = 'template_dynamic';
                } else if (args[0].type === 'ObjectExpression') {
                  const extracted = extractObjectConfig(args[0], codeSlice);
                  if (!extracted.hasUrl) {
                    skip = true;
                  } else {
                    url = extracted.url;
                    if (extracted.method) method = extracted.method;
                    isResolved = extracted.urlIsLiteral;
                    if (!isResolved) unresolvedReason = 'config_object';
                    const pl = extractPayloadFromObjectConfig(extracted, p, codeSlice);
                    payloadType = pl.payloadType;
                    payloadInline = pl.payloadInline;
                  }
                }

                // SDK 风格 (method(path, data))
                if (!payloadType && !payloadInline) {
                  const pl = extractPayloadFromSecondArg(args, p, codeSlice);
                  payloadType = pl.payloadType;
                  payloadInline = pl.payloadInline;
                }
              }

              paramTypes = extractAllParamTypes(p, codeSlice, codeToParse);

              if (!skip && (url || !isResolved)) {
                const entry = buildEntry(
                  isResolved, url, method, file, line,
                  codeSlice(p.node.start!, p.node.end!), imports, codeToParse,
                  paramsRaw, p.node, unresolvedReason,
                  [`Direct HTTP call: ${calleeName}()`],
                  payloadType, payloadInline, paramTypes
                );
                if (isResolved) tryAdd(entry);
                else tryAdd(entry);
              }
            }
          }
        },

        // ---- 规则 3: 字符串启发式 ----
        VariableDeclarator(p) {
          // 修复 3: 排除类型注解内的字符串（父节点是 TSTypeAnnotation 或 type parameter）
          const parent = p.parent as any;
          if (parent.typeAnnotation || parent.type === 'TSTypeParameterDeclaration') return;

          // 必须在模块顶层或函数顶层，不在嵌套对象/类型中
          const grandParent = p.parentPath?.parent as any;
          if (grandParent?.type === 'TSTypeAnnotation' || grandParent?.type === 'TSTypeLiteral') return;

          if (p.node.init && (p.node.init.type === 'StringLiteral' || p.node.init.type === 'TemplateLiteral')) {
            let value = '';
            let isResolved = false;
            if (p.node.init.type === 'StringLiteral') {
              value = p.node.init.value;
              isResolved = true;
            } else {
              const parts = extractTemplateLiteral(p.node.init, codeSlice);
              value = parts.url;
              isResolved = parts.isResolved;
            }

            for (const pattern of URL_PATH_PATTERNS) {
              if (pattern.test(value)) {
                const startLine = Math.max(0, p.node.loc!.start.line - 4);
                const endLine = Math.min(lines.length, p.node.loc!.end.line + 4);
                const snippet = lines.slice(startLine, endLine).join('\n');

                const entry = buildEntry(
                  isResolved, value, 'UNKNOWN', file, p.node.loc!.start.line,
                  codeToParse.slice(p.node.start!, p.node.end!), imports, codeToParse,
                  [], p.node,
                  isResolved ? undefined : 'potential_route',
                  ['潜在 API 路径定义（字符串启发式匹配）']
                );
                tryAdd(entry);
                break;
              }
            }
          }
        },
      });

    } catch {
      filesFailed++;
    }
  }

  console.log(`  Resolved: ${resolved.length}, Unresolved: ${unresolved.length}, Failed: ${filesFailed}`);

  return {
    resolved,
    unresolved,
    symbolTable,
    globalClients: Array.from(globalClients),
    stats: {
      filesScanned: files.length,
      filesFailed,
      resolvedCount: resolved.length,
      unresolvedCount: unresolved.length,
    },
  };
}

// ============================================================
// 辅助函数
// ============================================================

function extractUrl(
  arg: any,
  codeSlice: (s: number, e: number) => string,
  method: string,
  imports: Record<string, string>
): { url: string; isResolved: boolean; unresolvedReason?: UnresolvedReason } {
  if (!arg) return { url: '', isResolved: false, unresolvedReason: 'variable_url' };

  if (arg.type === 'StringLiteral') {
    return { url: arg.value, isResolved: true };
  }

  if (arg.type === 'TemplateLiteral') {
    const parts = extractTemplateLiteral(arg, codeSlice);
    return {
      url: parts.url,
      isResolved: parts.isResolved,
      unresolvedReason: parts.isResolved ? undefined : 'template_dynamic',
    };
  }

  if (arg.type === 'ObjectExpression') {
    const extracted = extractObjectConfig(arg, codeSlice);
    if (extracted.hasUrl) {
      return {
        url: extracted.url,
        isResolved: extracted.urlIsLiteral,
        unresolvedReason: extracted.urlIsLiteral ? undefined : 'config_object',
      };
    }
    // 修复 4: 对象无 url 属性 → 回退为 variable_url
    const exprCode = codeSlice(arg.start!, arg.end!);
    return {
      url: exprCode.length > 100 ? exprCode.slice(0, 100) + '...' : exprCode,
      isResolved: false,
      unresolvedReason: 'variable_url',
    };
  }

  // 无法静态解析 → 标记为变量 URL
  return {
    url: codeSlice(arg.start!, arg.end!),
    isResolved: false,
    unresolvedReason: 'variable_url',
  };
}

function extractTemplateLiteral(
  node: any,
  codeSlice: (s: number, e: number) => string
): { url: string; isResolved: boolean } {
  let url = '';
  let isResolved = true;
  for (let i = 0; i < node.quasis.length; i++) {
    const quasi = node.quasis[i];
    url += quasi.value.raw;
    const expr = node.expressions[i];
    if (expr) {
      const exprCode = codeSlice(expr.start!, expr.end!);
      // 简单常量传播（同文件内）
      if (expr.type === 'Identifier') {
        url += `{${exprCode}}`;
        isResolved = false; // 跨文件变量无法确定
      } else if (expr.type === 'MemberExpression') {
        url += `{${exprCode}}`;
        isResolved = false;
      } else {
        url += `{${exprCode}}`;
      }
    }
  }
  return { url, isResolved };
}

function extractObjectConfig(
  node: any,
  codeSlice: (s: number, e: number) => string
): { url: string; method: string; urlIsLiteral: boolean; hasUrl: boolean; dataVarName: string; dataInline: Record<string, any> | null } {
  let url = '';
  let method = '';
  let urlIsLiteral = false;
  let hasUrl = false;
  let dataVarName = '';
  let dataInline: Record<string, any> | null = null;

  if (node.properties) {
    for (const prop of node.properties) {
      if (prop.type === 'ObjectProperty' && prop.key.type === 'Identifier') {
        if (prop.key.name === 'url') {
          hasUrl = true;
          if (prop.value.type === 'StringLiteral') {
            url = prop.value.value;
            urlIsLiteral = true;
          } else if (prop.value.type === 'TemplateLiteral') {
            const parts = extractTemplateLiteral(prop.value, codeSlice);
            url = parts.url;
            urlIsLiteral = parts.isResolved;
          } else {
            url = `[UNRESOLVED: ${codeSlice(prop.value.start!, prop.value.end!)}]`;
            urlIsLiteral = false;
          }
        }
        if (prop.key.name === 'method' && prop.value.type === 'StringLiteral') {
          method = prop.value.value.toUpperCase();
        }
        // 捕获 data 字段：如果是标识符 → 函数参数引用；如果是对象字面量 → 内联结构
        if (prop.key.name === 'data') {
          if (prop.value.type === 'Identifier') {
            dataVarName = prop.value.name;
          } else if (prop.value.type === 'ObjectExpression') {
            dataInline = {};
            prop.value.properties.forEach((p: any) => {
              if (p.type === 'ObjectProperty' && p.key.type === 'Identifier') {
                dataInline![p.key.name] = codeSlice(p.value.start!, p.value.end!);
              }
            });
          }
        }
      }
    }
  }

  return { url, method, urlIsLiteral, hasUrl, dataVarName, dataInline };
}

/**
 * 从 CallExpression 向上遍历 AST，找到包含此调用的函数，检查指定参数是否有 TS 类型标注
 */
function findParamType(
  callPath: any,
  paramName: string,
  codeSlice: (s: number, e: number) => string
): string | null {
  let current = callPath.parentPath;
  let depth = 0;
  while (current && depth < 20) {
    const node = current.node;
    if (
      node.type === 'FunctionDeclaration' ||
      node.type === 'FunctionExpression' ||
      node.type === 'ArrowFunctionExpression' ||
      node.type === 'ObjectMethod'
    ) {
      const params = node.params || [];
      for (const param of params) {
        if (param.type === 'Identifier' && param.name === paramName) {
          if (param.typeAnnotation?.typeAnnotation) {
            return codeSlice(param.typeAnnotation.start!, param.typeAnnotation.end!).replace(/^:\s*/, '');
          }
        }
      }
      break;
    }
    if (node.type === 'Program' || node.type === 'ExportDefaultDeclaration') break;
    current = current.parentPath;
    depth++;
  }
  return null;
}

/**
 * 从 CallExpression 向上遍历 AST，找到包围函数，提取所有参数的 TS 类型标注
 * 返回 { paramName: typeName, ... }
 */
function extractAllParamTypes(
  callPath: any,
  codeSlice: (s: number, e: number) => string,
  fullCode?: string
): Record<string, string> {
  const result: Record<string, string> = {};
  let current = callPath.parentPath;
  let depth = 0;
  while (current && depth < 20) {
    const node = current.node;
    if (
      node.type === 'FunctionDeclaration' ||
      node.type === 'FunctionExpression' ||
      node.type === 'ArrowFunctionExpression' ||
      node.type === 'ObjectMethod'
    ) {
      const params = node.params || [];
      for (const param of params) {
        if (param.type === 'Identifier' && param.typeAnnotation?.typeAnnotation) {
          result[param.name] = codeSlice(param.typeAnnotation.start!, param.typeAnnotation.end!).replace(/^:\s*/, '');
        }
        // 解构参数: { iids, aid, type }: Params
        if (param.type === 'ObjectPattern' && fullCode) {
          const typeAnn = param.typeAnnotation?.typeAnnotation;
          if (typeAnn?.type === 'TSTypeReference' && typeAnn.typeName?.name) {
            const ifaceName = typeAnn.typeName.name;
            // 在同文件中查找 interface/type 定义，提取字段类型
            const fieldTypes = extractInterfaceFieldTypes(ifaceName, fullCode);
            for (const prop of (param.properties || [])) {
              if (prop.type === 'ObjectProperty' && prop.key.type === 'Identifier') {
                const propName = prop.key.name;
                result[propName] = fieldTypes[propName] || ifaceName;
              }
            }
          }
        }
      }
      break;
    }
    if (node.type === 'Program' || node.type === 'ExportDefaultDeclaration') break;
    current = current.parentPath;
    depth++;
  }
  return result;
}

/**
 * 在源码中查找 interface/type 定义，返回字段名→类型的映射
 */
function extractInterfaceFieldTypes(
  ifaceName: string,
  code: string
): Record<string, string> {
  const result: Record<string, string> = {};
  try {
    const ast = parse(code, { sourceType: 'module', plugins: ['typescript', 'jsx'], errorRecovery: true });
    traverse(ast, {
      TSInterfaceDeclaration(p: any) {
        if (p.node.id.name !== ifaceName) return;
        for (const member of p.node.body.body || []) {
          if (member.type === 'TSPropertySignature' && member.key.type === 'Identifier') {
            const name = member.key.name;
            const ta = member.typeAnnotation?.typeAnnotation;
            if (ta) result[name] = code.slice(ta.start!, ta.end!);
          }
        }
      },
      TSTypeAliasDeclaration(p: any) {
        if (p.node.id.name !== ifaceName) return;
        const ann = p.node.typeAnnotation;
        if (ann.type === 'TSTypeLiteral') {
          for (const member of ann.members || []) {
            if (member.type === 'TSPropertySignature' && member.key.type === 'Identifier') {
              const name = member.key.name;
              const ta = member.typeAnnotation?.typeAnnotation;
              if (ta) result[name] = code.slice(ta.start!, ta.end!);
            }
          }
        }
      },
    });
  } catch {}
  return result;
}

/**
 * 当 findParamType 找不到对应函数参数时，追踪函数体内的局部变量声明
 * 支持: const fd = new FormData() + fd.append('field', value) 模式
 *        const x = paramRef (参数引用传递)
 */
function traceLocalVariable(
  callPath: any,
  varName: string,
  codeSlice: (s: number, e: number) => string
): { payloadType?: string; payloadInline?: Record<string, string> } {
  let current = callPath.parentPath;
  let depth = 0;
  let funcBody: any = null;
  let funcParams: any[] = [];

  while (current && depth < 20) {
    const node = current.node;
    if (
      node.type === 'FunctionDeclaration' ||
      node.type === 'FunctionExpression' ||
      node.type === 'ArrowFunctionExpression' ||
      node.type === 'ObjectMethod'
    ) {
      funcParams = node.params || [];
      funcBody = node.body;
      break;
    }
    if (node.type === 'Program' || node.type === 'ExportDefaultDeclaration') break;
    current = current.parentPath;
    depth++;
  }

  if (!funcBody) return {};

  const bodyStmts = funcBody.type === 'BlockStatement' ? funcBody.body : [];
  if (!Array.isArray(bodyStmts)) return {};

  let isFormData = false;
  const formDataFields: Record<string, string> = {};

  for (const stmt of bodyStmts) {
    // const/let varName = new FormData() | varName = paramRef
    if (stmt.type === 'VariableDeclaration') {
      for (const decl of stmt.declarations || []) {
        if (decl.type === 'VariableDeclarator' && decl.id.type === 'Identifier' && decl.id.name === varName) {
          if (decl.init) {
            if (decl.init.type === 'NewExpression' && decl.init.callee.type === 'Identifier' && decl.init.callee.name === 'FormData') {
              isFormData = true;
            } else if (decl.init.type === 'Identifier') {
              for (const param of funcParams) {
                if (param.type === 'Identifier' && param.name === decl.init.name) {
                  if (param.typeAnnotation?.typeAnnotation) {
                    return { payloadType: codeSlice(param.typeAnnotation.start!, param.typeAnnotation.end!).replace(/^:\s*/, '') };
                  }
                }
              }
            }
          }
        }
      }
    }

    // varName.append('fieldName', valueExpr)
    if (stmt.type === 'ExpressionStatement' && stmt.expression.type === 'CallExpression') {
      const call = stmt.expression;
      if (call.callee.type === 'MemberExpression' &&
          call.callee.object.type === 'Identifier' && call.callee.object.name === varName &&
          call.callee.property.type === 'Identifier' && call.callee.property.name === 'append' &&
          call.arguments.length >= 2 && call.arguments[0].type === 'StringLiteral') {
        const fieldName = call.arguments[0].value;
        const valueArg = call.arguments[1];
        let valueType = 'any';
        if (valueArg.type === 'Identifier') {
          for (const param of funcParams) {
            if (param.type === 'Identifier' && param.name === valueArg.name) {
              valueType = param.typeAnnotation?.typeAnnotation
                ? codeSlice(param.typeAnnotation.start!, param.typeAnnotation.end!).replace(/^:\s*/, '')
                : valueArg.name;
              break;
            }
          }
          if (valueType === 'any') valueType = valueArg.name;
        } else if (valueArg.type === 'StringLiteral') {
          valueType = 'string';
        }
        formDataFields[fieldName] = valueType;
      }
    }
  }

  if (isFormData && Object.keys(formDataFields).length > 0) {
    return { payloadInline: formDataFields };
  }

  return {};
}

/**
 * 从 extractObjectConfig 结果中提取 payload 信息（config-object 模式: { url, method, data }）
 */
function extractPayloadFromObjectConfig(
  extracted: ReturnType<typeof extractObjectConfig>,
  p: any,
  codeSlice: (s: number, e: number) => string
): { payloadType?: string; payloadInline: Record<string, any> | null } {
  let payloadType: string | undefined;
  let payloadInline: Record<string, any> | null = null;

  if (extracted.dataVarName) {
    payloadType = findParamType(p, extracted.dataVarName, codeSlice) || undefined;
    if (!payloadType && !payloadInline) {
      const traced = traceLocalVariable(p, extracted.dataVarName, codeSlice);
      if (traced.payloadType) payloadType = traced.payloadType;
      if (traced.payloadInline) payloadInline = traced.payloadInline;
    }
  }
  if (extracted.dataInline) payloadInline = extracted.dataInline;

  return { payloadType, payloadInline };
}

/**
 * 从 SDK 风格调用参数中提取 payload（第二参数 = data）
 * 如 http.put(path, data) / http.post(path, data) / http.delete(path, data)
 */
function extractPayloadFromSecondArg(
  args: any[],
  p: any,
  codeSlice: (s: number, e: number) => string
): { payloadType?: string; payloadInline: Record<string, any> | null } {
  let payloadType: string | undefined;
  let payloadInline: Record<string, any> | null = null;

  if (args.length >= 2) {
    const secondArg = args[1];
    if (secondArg.type === 'Identifier') {
      payloadType = findParamType(p, secondArg.name, codeSlice) || undefined;
      if (!payloadType) {
        const traced = traceLocalVariable(p, secondArg.name, codeSlice);
        if (traced.payloadType) payloadType = traced.payloadType;
        if (traced.payloadInline) payloadInline = traced.payloadInline;
      }
    } else if (secondArg.type === 'ObjectExpression') {
      payloadInline = {};
      secondArg.properties.forEach((prop: any) => {
        if (prop.type === 'ObjectProperty' && prop.key.type === 'Identifier') {
          payloadInline![prop.key.name] = codeSlice(prop.value.start!, prop.value.end!);
        }
      });
    }
  }

  return { payloadType, payloadInline };
}

function buildEntry(
  isResolved: boolean,
  url: string,
  method: string,
  file: string,
  line: number,
  expression: string,
  imports: Record<string, string>,
  codeToParse: string,
  paramsRaw: string[],
  node: any,
  unresolvedReason?: UnresolvedReason,
  hints?: string[],
  payloadType?: string,
  payloadInline?: Record<string, any> | null,
  paramTypes?: Record<string, string>
): ResolvedEntry | UnresolvedEntry {
  const lines = codeToParse.split('\n');
  const startLine = Math.max(0, line - 8);
  const endLine = Math.min(lines.length, line + 8);
  const snippet = lines.slice(startLine, endLine).join('\n');

  const typeAnnotations: string[] = [];
  if (node.typeParameters?.params) {
    node.typeParameters.params.forEach((t: any) => {
      if (t.typeName?.name) typeAnnotations.push(t.typeName.name);
    });
  }

  if (isResolved) {
    const result: any = {
      url,
      method,
      sourceFile: file,
      line,
      expression,
      typeAnnotations,
      paramsRaw,
      snippet,
      imports,
    };
    if (payloadType) result.payloadType = payloadType;
    if (payloadInline) result.payloadInline = payloadInline;
    if (paramTypes) result.paramTypes = paramTypes;
    return result;
  }

  const result: any = {
    reason: unresolvedReason!,
    expression,
    sourceFile: file,
    line,
    imports,
    snippet,
    method,
    hints: hints || [],
  };
  if (payloadType) result.payloadType = payloadType;
  if (payloadInline) result.payloadInline = payloadInline;
  if (paramTypes) result.paramTypes = paramTypes;
  return result;
}
