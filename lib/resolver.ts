import * as fs from 'fs/promises';
import { existsSync, lstatSync, readFileSync } from 'fs';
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
      // Basic tsconfig.json parsing with simple comment stripping
      const tsConfigRaw = readFileSync(tsConfigPath, 'utf-8');
      const tsConfigClean = tsConfigRaw.replace(/\/\*[\s\S]*?\*\/|\/\/.*/g, '');
      const tsConfig = JSON.parse(tsConfigClean);
      if (tsConfig?.compilerOptions?.paths) {
        for (const [key, value] of Object.entries(tsConfig.compilerOptions.paths as Record<string, string[]>)) {
          const aliasKey = key.replace('/*', '');
          // Remove leading baseUrl or just use the raw path if it's relative
          let aliasValue = value[0].replace('/*', '');
          if (tsConfig.compilerOptions.baseUrl) {
             aliasValue = path.join(tsConfig.compilerOptions.baseUrl, aliasValue);
          }
          cachedAliasMap[aliasKey] = aliasValue;
        }
      }
    } catch (err) {
      console.warn('Failed to parse tsconfig.json paths');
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

    // We need to handle async in traverse carefully. 
    // Since traverse itself is sync, we can use a trick or just collect targets and process them after.
    const importToResolve: { symbolName: string, sourcePath: string, absolutePath: string }[] = [];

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
            absolutePath 
          });
        }
      }
    });

    if (definition) return definition;

    for (const item of importToResolve) {
      let resolvedSource = '';
      
      // Apply alias mapping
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
          const possiblePaths = [
              resolvedSource, 
              `${resolvedSource}.ts`, 
              `${resolvedSource}.js`, 
              path.join(resolvedSource, 'index.ts'),
              path.join(resolvedSource, 'index.js')
          ];
          for (const tryPath of possiblePaths) {
              if (existsSync(tryPath) && !lstatSync(tryPath).isDirectory()) {
                  const result = await resolveSymbol(symbolName, tryPath, projectRoot, currentAliasMap, visited);
                  if (result) {
                    return result;
                  }
              }
          }
      }
    }

    return definition;
  } catch (err) {
    return '';
  }
}
