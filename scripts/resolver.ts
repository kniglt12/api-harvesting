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
 * 解析 TS 类型定义的字段结构
 */
function parseTypeFields(typeCode: string): Record<string, any> | null {
  try {
    const ast = parse(typeCode, {
      sourceType: 'module',
      plugins: ['typescript', 'jsx'],
      errorRecovery: true,
    });

    const fields: Record<string, any> = {};

    traverse(ast, {
      TSInterfaceDeclaration(p) {
        p.node.body.body.forEach((member: any) => {
          if (member.type === 'TSPropertySignature' && member.key.type === 'Identifier') {
            const name = member.key.name;
            const optional = !!member.optional;
            const typeAnn = member.typeAnnotation?.typeAnnotation;
            let typeStr = 'any';
            if (typeAnn) {
              if (typeAnn.type === 'TSStringKeyword') typeStr = 'string';
              else if (typeAnn.type === 'TSNumberKeyword') typeStr = 'number';
              else if (typeAnn.type === 'TSBooleanKeyword') typeStr = 'boolean';
              else if (typeAnn.type === 'TSArrayType') typeStr = `${typeCode.slice(typeAnn.elementType.start!, typeAnn.elementType.end!)}[]`;
              else if (typeAnn.type === 'TSTypeReference' && typeAnn.typeName?.name) typeStr = typeAnn.typeName.name;
              else if (typeAnn.type === 'TSUnionType') typeStr = typeCode.slice(typeAnn.start!, typeAnn.end!).replace(/^\s*\|\s*/, '');
              else if (typeAnn.type === 'TSLiteralType' && typeAnn.literal) typeStr = typeAnn.literal.value?.toString() || typeCode.slice(typeAnn.start!, typeAnn.end!);
              else typeStr = typeCode.slice(typeAnn.start!, typeAnn.end!);
            }
            fields[name] = { type: typeStr, required: !optional };
          }
        });
      },
      TSTypeAliasDeclaration(p) {
        const typeAnn = p.node.typeAnnotation;
        if (typeAnn.type === 'TSTypeLiteral') {
          typeAnn.members.forEach((member: any) => {
            if (member.type === 'TSPropertySignature' && member.key.type === 'Identifier') {
              const name = member.key.name;
              const optional = !!member.optional;
              const ta = member.typeAnnotation?.typeAnnotation;
              let typeStr = 'any';
              if (ta) {
                if (ta.type === 'TSStringKeyword') typeStr = 'string';
                else if (ta.type === 'TSNumberKeyword') typeStr = 'number';
                else if (ta.type === 'TSBooleanKeyword') typeStr = 'boolean';
                else if (ta.type === 'TSArrayType') typeStr = `${typeCode.slice(ta.elementType.start!, ta.elementType.end!)}[]`;
                else if (ta.type === 'TSTypeReference' && ta.typeName?.name) typeStr = ta.typeName.name;
                else typeStr = typeCode.slice(ta.start!, ta.end!);
              }
              fields[name] = { type: typeStr, required: !optional };
            }
          });
        }
      },
    });

    return Object.keys(fields).length > 0 ? fields : null;
  } catch {
    return null;
  }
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
      return parseTypeFields(localDefinition);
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
              return parseTypeFields(typeDef);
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
          } else {
            const resolved = { ...updatedUnresolved[idx], ...resolution, resolved: true };
            updatedResolved.push(resolved);
            updatedUnresolved.splice(idx, 1);
          }
        }
      }
    }

    // 应用语义增强
    if (sem.enrichments) {
      for (const [key, enrichment] of Object.entries(sem.enrichments) as [string, any][]) {
        const target = updatedResolved.find((cmd: any) => cmd.url === key || cmd.url?.includes(key));
        if (target && enrichment.description) {
          target.description = enrichment.description;
        }
      }
    }
  }
  } // end if (existsSync(semanticsDir))

  // 自动解析 TS 类型定义：将 payload._type 引用替换为具体字段结构
  // JS 项目无类型标注，resolvePayloadFields 会返回 null，安全跳过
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
