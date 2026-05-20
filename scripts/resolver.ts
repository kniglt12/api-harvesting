import * as fs from 'fs/promises';
import { existsSync, lstatSync, readFileSync, readdirSync, writeFileSync } from 'fs';
import * as path from 'path';
import { parse } from '@babel/parser';
import _traverse from '@babel/traverse';

const traverse = (typeof _traverse === 'function' ? _traverse : (_traverse as any).default) as typeof _traverse;

interface CacheEntry {
  code: string;
  ast: any;
}
const fileCache = new Map<string, CacheEntry>();

let cachedAliasMap: Record<string, string> | null = null;

function getAliasMap(projectRoot: string): Record<string, string> {
  if (cachedAliasMap) return cachedAliasMap;

  cachedAliasMap = { '@': 'src', '$lib': 'src/lib', '$app': 'src/app' };

  const tsConfigPath = path.join(projectRoot, 'tsconfig.json');
  if (existsSync(tsConfigPath)) {
    try {
      const tsConfigRaw = readFileSync(tsConfigPath, 'utf-8');
      const tsConfigClean = tsConfigRaw.replace(/\/\*[\s\S]*?\*\/|\/\/.*/g, '');
      const tsConfig = JSON.parse(tsConfigClean);
      if (tsConfig?.compilerOptions?.paths) {
        for (const [key, value] of Object.entries(tsConfig.compilerOptions.paths as Record<string, string[]>)) {
          const aliasKey = key.replace('/*', '');
          let aliasValue = value[0].replace('/*', '');
          if (tsConfig.compilerOptions.baseUrl) {
            aliasValue = path.join(tsConfig.compilerOptions.baseUrl, aliasValue);
          }
          cachedAliasMap[aliasKey] = aliasValue;
        }
      }
    } catch {
      // tsconfig 解析失败，使用默认 alias
    }
  }
  return cachedAliasMap;
}

export async function resolveSymbol(
  symbolName: string,
  filePath: string,
  projectRoot: string,
  aliasMap?: Record<string, string>,
  visited = new Set<string>()
): Promise<string> {
  const currentAliasMap = aliasMap || getAliasMap(projectRoot);
  const absolutePath = path.isAbsolute(filePath) ? filePath : path.resolve(projectRoot, filePath);

  if (visited.has(`${symbolName}@${absolutePath}`)) return '';
  visited.add(`${symbolName}@${absolutePath}`);

  if (!existsSync(absolutePath) || lstatSync(absolutePath).isDirectory()) return '';

  try {
    let code = '';
    let ast: any = null;

    if (fileCache.has(absolutePath)) {
      const cached = fileCache.get(absolutePath)!;
      code = cached.code;
      ast = cached.ast;
    } else {
      code = await fs.readFile(absolutePath, 'utf-8');
      ast = parse(code, { sourceType: 'module', plugins: ['typescript', 'jsx'] });
      fileCache.set(absolutePath, { code, ast });
    }

    let definition = '';
    const importToResolve: { symbolName: string; sourcePath: string; absolutePath: string }[] = [];

    traverse(ast, {
      TSInterfaceDeclaration(p) {
        if (p.node.id.name === symbolName) {
          definition = code.slice(p.node.start!, p.node.end!);
        }
      },
      TSTypeAliasDeclaration(p) {
        if (p.node.id.name === symbolName) {
          definition = code.slice(p.node.start!, p.node.end!);
        }
      },
      VariableDeclaration(p) {
        p.node.declarations.forEach(decl => {
          if (decl.id.type === 'Identifier' && decl.id.name === symbolName) {
            definition = code.slice(p.node.start!, p.node.end!);
          }
        });
      },
      ImportDeclaration(p) {
        const specifier = p.node.specifiers.find(s => s.local.name === symbolName);
        if (specifier) {
          importToResolve.push({
            symbolName,
            sourcePath: p.node.source.value,
            absolutePath,
          });
        }
      },
    });

    if (definition) return definition;

    for (const item of importToResolve) {
      let resolvedSource = '';
      let aliasMatched = false;
      for (const [alias, replacement] of Object.entries(currentAliasMap)) {
        if (item.sourcePath === alias || item.sourcePath.startsWith(`${alias}/`)) {
          resolvedSource = path.resolve(projectRoot, item.sourcePath.replace(alias, replacement));
          aliasMatched = true;
          break;
        }
      }
      if (!aliasMatched && item.sourcePath.startsWith('.')) {
        resolvedSource = path.resolve(path.dirname(item.absolutePath), item.sourcePath);
      }
      if (resolvedSource) {
        const possiblePaths = [resolvedSource, `${resolvedSource}.ts`, `${resolvedSource}.js`, path.join(resolvedSource, 'index.ts'), path.join(resolvedSource, 'index.js')];
        for (const tryPath of possiblePaths) {
          if (existsSync(tryPath) && !lstatSync(tryPath).isDirectory()) {
            const result = await resolveSymbol(symbolName, tryPath, projectRoot, currentAliasMap, visited);
            if (result) return result;
          }
        }
      }
    }
    return definition;
  } catch {
    return '';
  }
}

/**
 * 从 TSTypeLiteral AST 节点提取字段
 */
function extractFieldsFromMembers(members: any[], typeCode: string, forceOptional: boolean): Record<string, any> {
  const fields: Record<string, any> = {};
  for (const member of members) {
    if (member.type === 'TSPropertySignature' && member.key.type === 'Identifier') {
      const name = member.key.name;
      const optional = forceOptional || !!member.optional;
      const ta = member.typeAnnotation?.typeAnnotation;
      let typeStr = 'any';
      if (ta) {
        if (ta.type === 'TSStringKeyword') typeStr = 'string';
        else if (ta.type === 'TSNumberKeyword') typeStr = 'number';
        else if (ta.type === 'TSBooleanKeyword') typeStr = 'boolean';
        else if (ta.type === 'TSArrayType') typeStr = `${typeCode.slice(ta.elementType.start!, ta.elementType.end!)}[]`;
        else if (ta.type === 'TSTypeReference' && ta.typeName?.name) typeStr = ta.typeName.name;
        else if (ta.type === 'TSUnionType') typeStr = typeCode.slice(ta.start!, ta.end!).replace(/^\s*\|\s*/, '');
        else if (ta.type === 'TSLiteralType' && ta.literal) typeStr = ta.literal.value?.toString() || typeCode.slice(ta.start!, ta.end!);
        else typeStr = typeCode.slice(ta.start!, ta.end!);
      }
      fields[name] = { type: typeStr, required: !optional };
    }
  }
  return fields;
}

/**
 * 解析 TS 类型定义的字段结构
 * 支持: interface, type literal, Array<{...}>, Partial<X>
 * 返回 null 表示无法解析（JS 项目或复杂类型）
 */
function parseTypeFields(typeCode: string, forceOptional = false): Record<string, any> | null {
  try {
    const ast = parse(typeCode, {
      sourceType: 'module',
      plugins: ['typescript', 'jsx'],
      errorRecovery: true,
    });

    const fields: Record<string, any> = {};

    traverse(ast, {
      TSInterfaceDeclaration(p) {
        Object.assign(fields, extractFieldsFromMembers(p.node.body.body, typeCode, forceOptional));
      },
      TSTypeAliasDeclaration(p) {
        const typeAnn = p.node.typeAnnotation;
        if (typeAnn.type === 'TSTypeLiteral') {
          // type X = { a: string; b: number }
          Object.assign(fields, extractFieldsFromMembers(typeAnn.members, typeCode, forceOptional));
        } else if (typeAnn.type === 'TSArrayType' && typeAnn.elementType.type === 'TSTypeLiteral') {
          // type X = { a: string }[]
          Object.assign(fields, extractFieldsFromMembers(typeAnn.elementType.members, typeCode, forceOptional));
        } else if (typeAnn.type === 'TSTypeReference' && (typeAnn as any).typeParameters?.params?.length > 0) {
          // type X = Partial<Y> | Pick<Y, ...> — 标记需要递归解析
          const typeName = ((typeAnn as any).typeName as any)?.name;
          const innerType = (typeAnn as any).typeParameters.params[0];
          if (innerType.type === 'TSTypeReference' && (innerType.typeName as any)?.name) {
            // Partial<Foo> -> 需要外部递归，标记 _ref 供 resolvePayloadFields 处理
            fields['__recursive_ref__'] = {
              refType: (innerType.typeName as any).name,
              wrapper: typeName, // Partial, Pick, Omit, etc.
            };
          }
        } else if (typeAnn.type === 'TSUnionType') {
          // type X = { a: string } | { b: number }
          // 取第一个分支的 TSTypeLiteral，并标记所有字段为 optional
          const firstLiteral = typeAnn.types.find((t: any) => t.type === 'TSTypeLiteral') as any;
          if (firstLiteral) {
            Object.assign(fields, extractFieldsFromMembers(firstLiteral.members, typeCode, true));
          }
          // 同时尝试合并其他分支的字段
          for (const t of typeAnn.types) {
            if (t.type === 'TSTypeLiteral' && t !== firstLiteral) {
              for (const member of (t as any).members) {
                if (member.type === 'TSPropertySignature' && member.key.type === 'Identifier') {
                  const name = member.key.name;
                  if (!fields[name]) {
                    const ta = member.typeAnnotation?.typeAnnotation;
                    let typeStr = 'any';
                    if (ta) {
                      if (ta.type === 'TSStringKeyword') typeStr = 'string';
                      else if (ta.type === 'TSNumberKeyword') typeStr = 'number';
                      else if (ta.type === 'TSBooleanKeyword') typeStr = 'boolean';
                      else typeStr = typeCode.slice(ta.start!, ta.end!);
                    }
                    fields[name] = { type: typeStr, required: false };
                  }
                }
              }
            }
          }
        }
      },
    });

    // 如果有递归引用标记，清除它（外部 resolvePayloadFields 会处理）
    if (fields['__recursive_ref__'] && Object.keys(fields).length === 1) {
      return fields; // 只有引用标记，返回让外部处理
    }
    delete fields['__recursive_ref__'];

    return Object.keys(fields).length > 0 ? fields : null;
  } catch {
    return null;
  }
}

/**
 * 处理 Partial<X> 等包装类型，递归解析引用
 */
async function resolveWithRecursion(
  typeDef: string,
  sourceFilePath: string,
  sourceCode: string,
  typeName: string,
  projectRoot: string,
  aliasMap: Record<string, string>
): Promise<Record<string, any> | null> {
  const fields = parseTypeFields(typeDef);
  if (!fields) return null;

  const ref = fields['__recursive_ref__'];
  if (!ref) return fields;

  delete fields['__recursive_ref__'];
  const { refType, wrapper } = ref as { refType: string; wrapper: string };
  const inner = await resolvePayloadFields(refType, sourceFilePath, projectRoot);
  if (inner) {
    const result: Record<string, any> = {};
    for (const [key, val] of Object.entries(inner)) {
      result[key] = { ...(val as any), required: wrapper === 'Partial' ? false : (val as any).required };
    }
    return Object.keys(result).length > 0 ? result : null;
  }
  return null;
}

/**
 * 根据 sourceFile 的 import 映射，定位并解析指定的 TS 类型
 */
async function resolvePayloadFields(
  typeName: string,
  sourceFile: string,
  projectRoot: string
): Promise<Record<string, any> | null> {
  const aliasMap = getAliasMap(projectRoot);
  const absolutePath = path.resolve(projectRoot, sourceFile);

  if (!existsSync(absolutePath)) return null;

  try {
    // 读取源文件，找到 typeName 的 import 来源
    const code = await fs.readFile(absolutePath, 'utf-8');
    const ast = parse(code, { sourceType: 'module', plugins: ['typescript', 'jsx'], errorRecovery: true });

    const importSources: string[] = [];
    let localDefinition = '';
    let foundType = false;

    traverse(ast, {
      ImportDeclaration(p) {
        if (p.node.specifiers.some(s => s.local.name === typeName)) {
          importSources.push(p.node.source.value);
        }
      },
      TSInterfaceDeclaration(p) {
        if (p.node.id.name === typeName) {
          localDefinition = code.slice(p.node.start!, p.node.end!);
          foundType = true;
        }
      },
      TSTypeAliasDeclaration(p) {
        if (p.node.id.name === typeName) {
          localDefinition = code.slice(p.node.start!, p.node.end!);
          foundType = true;
        }
      },
    });

    // 优先使用本地定义
    if (foundType && localDefinition) {
      return await resolveWithRecursion(localDefinition, absolutePath, code, typeName, projectRoot, aliasMap);
    }

    // 追踪 import 来源
    for (const imp of importSources) {
      let resolvedSource = '';
      for (const [alias, replacement] of Object.entries(aliasMap)) {
        if (imp === alias || imp.startsWith(`${alias}/`)) {
          resolvedSource = path.resolve(projectRoot, imp.replace(alias, replacement));
          break;
        }
      }
      if (!resolvedSource && imp.startsWith('.')) {
        resolvedSource = path.resolve(path.dirname(absolutePath), imp);
      }

      if (resolvedSource) {
        const possiblePaths = [resolvedSource, `${resolvedSource}.ts`, `${resolvedSource}.js`, path.join(resolvedSource, 'index.ts')];
        for (const tryPath of possiblePaths) {
          if (existsSync(tryPath) && !lstatSync(tryPath).isDirectory()) {
            const defCode = await fs.readFile(tryPath, 'utf-8');
            const defAst = parse(defCode, { sourceType: 'module', plugins: ['typescript', 'jsx'], errorRecovery: true });

            let typeDef = '';
            traverse(defAst, {
              TSInterfaceDeclaration(p) {
                if (p.node.id.name === typeName) {
                  typeDef = defCode.slice(p.node.start!, p.node.end!);
                }
              },
              TSTypeAliasDeclaration(p) {
                if (p.node.id.name === typeName) {
                  typeDef = defCode.slice(p.node.start!, p.node.end!);
                }
              },
            });

            if (typeDef) {
              return await resolveWithRecursion(typeDef, tryPath, defCode, typeName, projectRoot, aliasMap);
            }
          }
        }
      }
    }

    return null;
  } catch {
    return null;
  }
}

/**
 * 解析参数类型定义 — 展开 enum/union 为可选值列表
 * 返回 { type: "enum"|"union"|"string", values?: [...] }
 */
async function resolveParamTypeDef(
  typeName: string,
  projectRoot: string
): Promise<{ type: string; values?: string[] } | null> {
  // 排除基础类型
  if (/^(string|number|boolean|any|void|never|unknown|null|undefined|File|Blob|FormData)$/.test(typeName)) {
    return { type: typeName.toLowerCase() };
  }

  // 尝试名称变体：精确匹配 + 首字母大写 + 全大写
  const nameVariants = [...new Set([typeName, typeName.charAt(0).toUpperCase() + typeName.slice(1), typeName.toUpperCase()])];

  // 先尝试常量文件
  const candidateFiles: string[] = [];
  const constantsFile = path.join(projectRoot, 'src', 'constants', 'team.ts');
  if (existsSync(constantsFile)) candidateFiles.push(constantsFile);
  // 也搜 config 目录
  const configDir = path.join(projectRoot, 'src', 'config');
  if (existsSync(configDir)) {
    for (const entry of readdirSync(configDir)) {
      if (entry.endsWith('.ts')) candidateFiles.push(path.join(configDir, entry));
    }
  }
  // 也搜 types 目录
  const typesDir = path.join(projectRoot, 'src', 'types');
  if (existsSync(typesDir)) {
    for (const entry of readdirSync(typesDir)) {
      if (entry.endsWith('.ts')) candidateFiles.push(path.join(typesDir, entry));
    }
  }

  // 泛搜 src/ 下的 .ts 文件
  try {
    const srcDir = path.join(projectRoot, 'src');
    if (existsSync(srcDir)) {
      const walkDir = (dir: string): string[] => {
        const results: string[] = [];
        for (const entry of readdirSync(dir)) {
          const full = path.join(dir, entry);
          if (lstatSync(full).isDirectory() && !entry.startsWith('.') && entry !== 'node_modules') {
            results.push(...walkDir(full));
          } else if (entry.endsWith('.ts') && !entry.endsWith('.d.ts')) {
            results.push(full);
          }
        }
        return results;
      };
      for (const f of walkDir(srcDir)) {
        if (!candidateFiles.includes(f)) candidateFiles.push(f);
      }
    }
  } catch {}

  for (const filePath of candidateFiles) {
    try {
      const code = readFileSync(filePath, 'utf-8');
      // 快速检查：文件是否包含任意名称变体
      if (!nameVariants.some(v => code.includes(v))) continue;

      const ast = parse(code, { sourceType: 'module', plugins: ['typescript', 'jsx'], errorRecovery: true });
      let result: { type: string; values?: string[] } | null = null;

      traverse(ast, {
        // 优先匹配 const 对象 (如 Group = { web: ..., lab: ... })，其 key 通常是实际 API 值
        // 注意：不检查 if(result) 以便覆盖前面 enum 的匹配结果
        VariableDeclaration(p: any) {
          for (const decl of p.node.declarations || []) {
            if (decl.id?.type === 'Identifier' && nameVariants.includes(decl.id.name)) {
              const init = decl.init?.type === 'TSAsExpression' ? decl.init.expression : decl.init;
              if (init?.type === 'ObjectExpression') {
                const values: string[] = [];
                for (const prop of init.properties) {
                  if (prop.type === 'ObjectProperty' || prop.type === 'ObjectMethod') {
                    if (prop.key.type === 'Identifier') {
                      values.push(prop.key.name);
                    } else if (prop.key.type === 'StringLiteral') {
                      values.push(prop.key.value);
                    }
                  }
                }
                if (values.length > 0) {
                  result = { type: 'enum', values };
                }
              } else if (init?.type === 'ArrayExpression') {
                // const X = ["v1", "v2", ...] 或 const X = ["v1", "v2"] as const
                const values: string[] = [];
                for (const elem of init.elements || []) {
                  if (elem?.type === 'StringLiteral') {
                    values.push(elem.value);
                  } else if (elem?.type === 'NumericLiteral') {
                    values.push(elem.value.toString());
                  }
                }
                if (values.length > 0) {
                  result = { type: 'enum', values };
                }
              }
            }
          }
        },
        TSEnumDeclaration(p: any) {
          if (result) return;
          if (nameVariants.includes(p.node.id.name)) {
            const values: string[] = [];
            for (const member of p.node.members) {
              if (member.initializer) {
                if (member.initializer.type === 'StringLiteral') {
                  values.push(member.initializer.value);
                } else if (member.initializer.type === 'NumericLiteral') {
                  values.push(member.initializer.value.toString());
                } else {
                  values.push(member.id?.name || '');
                }
              } else if (member.id) {
                values.push(member.id.name);
              }
            }
            if (values.length > 0) {
              result = { type: 'enum', values };
            }
          }
        },
        TSTypeAliasDeclaration(p: any) {
          if (result) return;
          if (p.node.id.name === typeName) {
            const ann = p.node.typeAnnotation;
            if (ann.type === 'TSUnionType') {
              const values: string[] = [];
              for (const t of ann.types) {
                if (t.type === 'TSLiteralType' && t.literal) {
                  values.push(t.literal.value?.toString() || '');
                }
              }
              if (values.length > 0) {
                result = { type: 'union', values };
              }
            } else if (ann.type === 'TSStringKeyword') {
              result = { type: 'string' };
            } else if (ann.type === 'TSNumberKeyword') {
              result = { type: 'number' };
            } else if (ann.type === 'TSBooleanKeyword') {
              result = { type: 'boolean' };
            }
          }
        },
      });

      if (result) return result;
    } catch {}
  }

  return null;
}

/**
 * 从调用者 AST 节点推断字段类型
 */
function inferValueType(valueNode: any): string {
  if (!valueNode) return 'string';
  switch (valueNode.type) {
    case 'StringLiteral': return 'string';
    case 'NumericLiteral': return 'number';
    case 'BooleanLiteral': return 'boolean';
    case 'Identifier':
      if (/^(file|blob|image|resume)$/i.test(valueNode.name)) return 'File';
      return 'string';
    case 'CallExpression':
      if (valueNode.callee?.name === 'String') return 'string';
      if (valueNode.callee?.name === 'Number') return 'number';
      if (valueNode.callee?.name === 'Boolean') return 'boolean';
      return 'any';
    case 'MemberExpression': return 'string';
    case 'ConditionalExpression': return 'string';
    default: return 'string';
  }
}

/**
 * 提取源文件的主导出名
 */
function extractExportName(sourceFile: string, projectRoot: string): string | null {
  try {
    const absPath = path.resolve(projectRoot, sourceFile);
    if (!existsSync(absPath)) return null;
    const code = readFileSync(absPath, 'utf-8');
    const ast = parse(code, { sourceType: 'module', plugins: ['typescript', 'jsx'], errorRecovery: true });
    let name: string | null = null;
    traverse(ast, {
      ExportNamedDeclaration(p: any) {
        if (name) return;
        const decl = p.node.declaration;
        if (decl?.type === 'VariableDeclaration') {
          for (const d of decl.declarations || []) {
            if (d.id?.name) { name = d.id.name; break; }
          }
        } else if (decl?.type === 'FunctionDeclaration' && decl.id?.name) {
          name = decl.id.name;
        }
      },
      ExportDefaultDeclaration(p: any) {
        if (name) return;
        const decl = p.node.declaration;
        if (decl?.type === 'FunctionDeclaration' && decl.id?.name) {
          name = decl.id.name;
        }
      },
    });
    return name;
  } catch { return null; }
}

/**
 * 搜索项目中引用 exportName 的所有文件
 */
function findCallerFiles(exportName: string, projectRoot: string): string[] {
  const results: string[] = [];
  const srcDir = path.join(projectRoot, 'src');
  if (!existsSync(srcDir)) return results;

  const walkDir = (dir: string): void => {
    for (const entry of readdirSync(dir)) {
      const full = path.join(dir, entry);
      if (lstatSync(full).isDirectory() && !entry.startsWith('.') && entry !== 'node_modules') {
        walkDir(full);
      } else if (entry.endsWith('.ts') || entry.endsWith('.svelte')) {
        try {
          if (readFileSync(full, 'utf-8').includes(exportName)) {
            results.push(full);
          }
        } catch {}
      }
    }
  };
  walkDir(srcDir);
  return results;
}

/**
 * 从调用者文件中通用提取 payload 字段
 * 支持模式：
 *   1. xxx.append("key", value) — FormData 直接字段
 *   2. xxx.append(key, value) where key from Object.entries({...}) — FormData 循环字段
 */
function extractPayloadFieldsFromCallers(
  callerFiles: string[],
  _projectRoot: string
): Map<string, { type: string; values: string[] }> {
  const fields: Map<string, { type: string; values: string[] }> = new Map();

  for (const callerPath of callerFiles) {
    try {
      const code = readFileSync(callerPath, 'utf-8');
      if (!code.includes('.append(')) continue;
      const ast = parse(code, { sourceType: 'module', plugins: ['typescript', 'jsx'], errorRecovery: true });

      // Pass 1: 收集 Object.entries({...}) → key 集合，按解构变量名索引
      const loopKeySets: Map<string, string[]> = new Map();
      traverse(ast, {
        ForOfStatement(p: any) {
          const right = p.node.right;
          if (
            right?.type === 'CallExpression' &&
            right.callee?.type === 'MemberExpression' &&
            right.callee.object?.type === 'Identifier' &&
            right.callee.object.name === 'Object' &&
            right.callee.property?.name === 'entries' &&
            right.arguments.length >= 1 &&
            right.arguments[0].type === 'ObjectExpression'
          ) {
            const left = p.node.left;
            if (left?.type === 'VariableDeclaration' && left.declarations[0]?.id?.type === 'ArrayPattern') {
              const elements = left.declarations[0].id.elements;
              const keyName = elements[0]?.type === 'Identifier' ? elements[0].name : null;
              if (keyName) {
                const objKeys: string[] = [];
                for (const prop of right.arguments[0].properties) {
                  if (prop.type === 'ObjectProperty' || prop.type === 'ObjectMethod') {
                    if (prop.key.type === 'Identifier') objKeys.push(prop.key.name);
                    else if (prop.key.type === 'StringLiteral') objKeys.push(prop.key.value);
                  }
                }
                if (objKeys.length > 0) {
                  const existing = loopKeySets.get(keyName) || [];
                  for (const k of objKeys) { if (!existing.includes(k)) existing.push(k); }
                  loopKeySets.set(keyName, existing);
                }
              }
            }
          }
        },
      });

      // Pass 2: 提取 .append() 字段
      traverse(ast, {
        CallExpression(p: any) {
          const callee = p.node.callee;
          if (
            callee.type !== 'MemberExpression' ||
            callee.property?.type !== 'Identifier' ||
            callee.property.name !== 'append' ||
            p.node.arguments.length < 1
          ) return;

          const firstArg = p.node.arguments[0];
          // 模式 1: .append("literalKey", value)
          if (firstArg.type === 'StringLiteral') {
            if (!fields.has(firstArg.value)) {
              fields.set(firstArg.value, {
                type: p.node.arguments.length >= 2 ? inferValueType(p.node.arguments[1]) : 'string',
                values: [],
              });
            }
            if (p.node.arguments.length >= 2 && p.node.arguments[1].type === 'StringLiteral') {
              const v = p.node.arguments[1].value;
              if (!fields.get(firstArg.value)!.values.includes(v)) {
                fields.get(firstArg.value)!.values.push(v);
              }
            }
            return;
          }

          // 模式 2: .append(keyVar, value) — 从 Object.entries 循环中来
          if (firstArg.type === 'Identifier' && loopKeySets.has(firstArg.name)) {
            for (const key of loopKeySets.get(firstArg.name)!) {
              if (!fields.has(key)) {
                fields.set(key, { type: 'string', values: [] });
              }
            }
          }
        },
      });
    } catch {}
  }

  return fields;
}

/**
 * Reduce 阶段：合并 AI 语义分析结果 + 自动解析 TS 类型定义
 */
export async function runResolver(projectPath: string = 'temp_repo') {
  const mapPath = path.join(projectPath, 'audit-results', 'command-map.json');
  const semanticsDir = path.join(projectPath, 'audit-results', 'resolved_semantics');

  if (!existsSync(mapPath)) {
    console.error('Missing audit-results/command-map.json');
    process.exit(1);
  }

  const apiMap = JSON.parse(readFileSync(mapPath, 'utf8'));

  let updatedResolved: any[] = [...(apiMap.resolved || [])];
  let updatedUnresolved: any[] = [...(apiMap.unresolved || [])];

  // AI 语义合并（如果有 chunk_vars.json 文件）
  if (existsSync(semanticsDir)) {
    const files = readdirSync(semanticsDir).filter((f: string) => f.endsWith('.json'));
    const allSemantics: any[] = files.map((file: string) => {
      return JSON.parse(readFileSync(path.join(semanticsDir, file), 'utf8'));
    });

  // 应用去噪规则 (resolved + unresolved)
  for (const sem of allSemantics) {
    if (sem.denoise_rules) {
      for (const rule of sem.denoise_rules) {
        if (rule.action === 'remove') {
          const pattern = rule.pattern;
          const target = rule.target || 'both';
          if (target === 'resolved' || target === 'both') {
            updatedResolved = updatedResolved.filter(
              (cmd: any) => !(cmd.sourceFile || '').replace(/\\/g, '/').includes(pattern)
                && !(cmd.description || '').includes(pattern)
            );
          }
          if (target === 'unresolved' || target === 'both') {
            updatedUnresolved = updatedUnresolved.filter(
              (cmd: any) => !(cmd.sourceFile || '').replace(/\\/g, '/').includes(pattern)
                && !(cmd.description || '').includes(pattern)
            );
          }
        }
      }
    }
  }

  // 应用 AI 解析结果：将 unresolved 转为 resolved
  for (const sem of allSemantics) {
    if (sem.resolutions) {
      for (const [key, resolution] of Object.entries(sem.resolutions) as [string, any][]) {
        const idx = updatedUnresolved.findIndex(
          (cmd: any) => cmd.sourceFile === resolution.sourceFile && cmd.lineNumber === resolution.lineNumber
        );
        if (idx !== -1) {
          if (resolution.denoise_action === 'remove' || resolution.alias_to) {
            // alias 或噪声条目：从 unresolved 移除，不推入 resolved（避免重复计数）
            updatedUnresolved.splice(idx, 1);
          } else if (resolution.splits) {
            // 一对多拆分：一个 unresolved 条目拆成多个 resolved
            for (const split of resolution.splits) {
              const url = split.resolved_url || updatedUnresolved[idx].url;
              updatedResolved.push({ ...updatedUnresolved[idx], ...split, url, resolved: true });
            }
            updatedUnresolved.splice(idx, 1);
          } else {
            const url = resolution.resolved_url || updatedUnresolved[idx].url;
            const resolved = { ...updatedUnresolved[idx], ...resolution, url, resolved: true };
            updatedResolved.push(resolved);
            updatedUnresolved.splice(idx, 1);
          }
        }
      }
    }

    // 应用语义增强 (key 格式: "METHOD /url")
    if (sem.enrichments) {
      for (const [key, enrichment] of Object.entries(sem.enrichments) as [string, any][]) {
        const target = updatedResolved.find((cmd: any) => `${cmd.method} ${cmd.url}` === key);
        if (!target) continue;
        if (enrichment.description) target.description = enrichment.description;
      }
    }
  }
  } // end if (existsSync(semanticsDir))

  // ---- 修复 params：为所有条目重新生成/补全路径参数 ----
  for (const cmd of updatedResolved) {
    const pathVars = (cmd.url || '').match(/\{([a-zA-Z0-9_.]+)\}/g);
    if (!pathVars) continue;
    const paramNamesArr: string[] = pathVars.map((pv: string) => pv.replace(/[{}]/g, ''));
    const urlParamNames = new Set(paramNamesArr);
    const existingNames = new Set((cmd.params || []).map((p: any) => p.name));
    const needsRegen = !cmd.params || cmd.params.length === 0 || urlParamNames.size !== existingNames.size;
    if (needsRegen) {
      cmd.params = paramNamesArr.map((name: string) => {
        const type = (cmd.paramTypes as any)?.[name] || 'string';
        return { name, type, location: 'path', description: `路径参数 ${name}` };
      });
    }
  }

  // ---- 解析 param 类型：展开 enum/union 为可选值列表 ----
  for (const cmd of updatedResolved) {
    for (const param of (cmd.params || [])) {
      // 如果是之前解析过的 enum/union，恢复到原始扫描类型以便重新解析
      const rawType = (cmd.paramTypes as any)?.[param.name];
      if (rawType && (param.type === 'enum' || param.type === 'union' || !param.type)) {
        param.type = rawType;
        delete param.values;
      }
      // 只解析首字母大写的类型名（潜在 TS 类型），跳过基础类型
      if (param.type && /^[A-Z]/.test(param.type)) {
        const resolved = await resolveParamTypeDef(param.type, projectPath);
        if (resolved) {
          param.type = resolved.type;
          if (resolved.values) param.values = resolved.values;
        }
      }
      // 名称推断：当类型为基本类型时，尝试按参数名搜索项目中对应的 enum/const
      if (param.type && /^(string|number|boolean)$/.test(param.type) && param.name) {
        const guessedType = param.name.charAt(0).toUpperCase() + param.name.slice(1);
        if (guessedType.toLowerCase() !== param.type.toLowerCase()) { // 避免 "string" -> "String" 无意义推断
          const resolved = await resolveParamTypeDef(guessedType, projectPath);
          if (resolved) {
            param.type = resolved.type;
            if (resolved.values) param.values = resolved.values;
          }
        }
      }
    }
  }

  // ---- Step A: 通过 TS 类型定义展开 payload._type ----
  for (const cmd of updatedResolved) {
    if (cmd.payload?._type && cmd.sourceFile) {
      const resolvedFields = await resolvePayloadFields(cmd.payload._type, cmd.sourceFile, projectPath);
      if (resolvedFields) {
        delete cmd.payload._type;
        delete cmd.payload._source;
        for (const [key, val] of Object.entries(resolvedFields)) {
          cmd.payload[key] = val;
        }
      }
    }
  }

  // ---- Step B: 对仍未展开的 _type（如 FormData、无 TS 定义的类型），走调用者追踪 ----
  // 通用策略：找到谁调用了这个 API 封装函数，从调用者的数据构造代码中提取字段
  for (const cmd of updatedResolved) {
    if (!cmd.payload?._type || !cmd.sourceFile) continue;

    const exportName = extractExportName(cmd.sourceFile, projectPath);
    if (!exportName) continue;

    const callerFiles = findCallerFiles(exportName, projectPath);
    const collectedFields = extractPayloadFieldsFromCallers(callerFiles, projectPath);

    if (collectedFields.size > 0) {
      delete cmd.payload._type;
      if (cmd.payload._source) delete cmd.payload._source;
      for (const key of Object.keys(cmd.payload)) {
        if (key.startsWith('_')) delete cmd.payload[key];
      }
      for (const [key, { type, values }] of collectedFields) {
        const field: any = { type, required: true, description: key };
        if (values.length > 0 && values.length <= 5) {
          field.values = values;
          field.type = 'enum';
        }
        cmd.payload[key] = field;
      }
    }
  }

  // 解析 payload 字段中的 enum/union 类型，展开可选值列表
  for (const cmd of updatedResolved) {
    if (!cmd.payload) continue;
    for (const [key, field] of Object.entries(cmd.payload) as [string, any][]) {
      if (key.startsWith('_')) continue;
      if (field.type && /^[A-Z]/.test(field.type)) {
        const resolved = await resolveParamTypeDef(field.type, projectPath);
        if (resolved) {
          field.type = resolved.type;
          if (resolved.values) field.values = resolved.values;
        }
      }
      // 名称推断：payload 字段的 type 是基础类型时，按字段名搜索 enum/const
      if (field.type && /^(string|number|boolean)$/.test(field.type) && key) {
        const guessedType = key.charAt(0).toUpperCase() + key.slice(1);
        if (guessedType.toLowerCase() !== field.type.toLowerCase()) {
          const resolved = await resolveParamTypeDef(guessedType, projectPath);
          if (resolved) {
            field.type = resolved.type;
            if (resolved.values) field.values = resolved.values;
          }
        }
      }
    }
  }

  // ---- 清理 GET 端点的 payload（GET 请求不应有请求体，fetch options 不是 payload） ----
  for (const cmd of updatedResolved) {
    if (cmd.method === 'GET' && cmd.payload) {
      const keys = Object.keys(cmd.payload).filter((k: string) => !k.startsWith('_'));
      if (keys.length > 0 && keys.every((k: string) => ['credentials', 'mode', 'cache', 'redirect', 'headers'].includes(k))) {
        delete cmd.payload;
      }
    }
  }

  const result = {
    globalConfig: apiMap.globalConfig,
    resolved: updatedResolved,
    unresolved: updatedUnresolved,
  };

  writeFileSync(mapPath, JSON.stringify(result, null, 2));
  console.log(`Resolver complete: ${updatedResolved.length} resolved, ${updatedUnresolved.length} still unresolved.`);
}

if (process.argv[1].includes('resolver.ts')) {
  const pPath = process.argv[2] || 'temp_repo';
  runResolver(pPath);
}
