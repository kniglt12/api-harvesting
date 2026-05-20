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
 * Reduce 阶段：合并 AI 语义分析结果到主干 command-map
 */
export function runResolver(projectPath: string = 'temp_repo') {
  const mapPath = path.join(projectPath, 'audit-results', 'command-map.json');
  const semanticsDir = path.join(projectPath, 'audit-results', 'resolved_semantics');

  if (!existsSync(mapPath) || !existsSync(semanticsDir)) {
    console.error('Missing audit-results/command-map.json or resolved_semantics/');
    process.exit(1);
  }

  const apiMap = JSON.parse(readFileSync(mapPath, 'utf8'));
  const files = readdirSync(semanticsDir).filter((f: string) => f.endsWith('.json'));

  let updatedResolved: any[] = [...(apiMap.resolved || [])];
  let updatedUnresolved: any[] = [...(apiMap.unresolved || [])];

  const allSemantics: any[] = files.map((file: string) => {
    return JSON.parse(readFileSync(path.join(semanticsDir, file), 'utf8'));
  });

  // 应用去噪规则
  for (const sem of allSemantics) {
    if (sem.denoise_rules) {
      for (const rule of sem.denoise_rules) {
        if (rule.action === 'remove') {
          updatedResolved = updatedResolved.filter(
            (cmd: any) => !(cmd.sourceFile || '').replace(/\\/g, '/').includes(rule.pattern)
          );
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
          const resolved = { ...updatedUnresolved[idx], ...resolution, resolved: true };
          updatedResolved.push(resolved);
          updatedUnresolved.splice(idx, 1);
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
