import * as fs from 'fs/promises';
import { existsSync, lstatSync, readFileSync, readdirSync, writeFileSync } from 'fs';
import * as path from 'path';
import { parse } from '@babel/parser';
import _traverse from '@babel/traverse';

const traverse = (typeof _traverse === 'function' ? _traverse : (_traverse as any).default) as typeof _traverse;

/**
 * 通用语义解析器 (Semantic Resolver)
 * 职责：执行 Map-Reduce 中的 Reduce 阶段，将所有 AI 分片语义合并至主干。
 */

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
  } catch (err) {
    return '';
  }
}

export function runResolver(projectPath: string = 'temp_repo') {
  const mapPath = path.join(projectPath, 'audit-results', 'command-map.json');
  const semanticsDir = path.join(projectPath, 'audit-results', 'resolved_semantics');

  if (!existsSync(mapPath) || !existsSync(semanticsDir)) {
    console.error('Missing required audit-results directory or command-map.json.');
    process.exit(1);
  }

  const commandMap = JSON.parse(readFileSync(mapPath, 'utf8'));
  const files = readdirSync(semanticsDir).filter((f: string) => f.endsWith('.json'));

  let updatedMap: any = {};
  const globalEnums: any = {};

  const allSemantics: any[] = files.map((file: string) => {
    const content = JSON.parse(readFileSync(path.join(semanticsDir, file), 'utf8'));
    if (content.enums) Object.assign(globalEnums, content.enums);
    return content;
  });

  for (const [key, spec] of Object.entries(commandMap) as [string, any][]) {
    const sourceFile = spec.sourceFile || '';
    let isNoise = false;
    allSemantics.forEach(s => {
      if (s.denoise_rules) {
        s.denoise_rules.forEach((rule: any) => {
          if (rule.action === 'remove' && sourceFile.replace(/\\/g, '/').includes(rule.pattern)) isNoise = true;
        });
      }
    });
    if (isNoise) continue;

    let semanticRef: any = null;
    allSemantics.forEach(s => {
      if (s.dynamic_resolutions && s.dynamic_resolutions[key]) semanticRef = s.dynamic_resolutions[key];
    });

    const newSpec = { ...spec };
    
    // SCHEMA ENFORCEMENT: Separate body params into payload
    if (newSpec.params) {
        const bodyParam = newSpec.params.find((p: any) => p.location === 'body');
        if (bodyParam) {
            newSpec.payload = { [bodyParam.name]: { type: bodyParam.type, description: bodyParam.description } };
            newSpec.params = newSpec.params.filter((p: any) => p.location !== 'body');
        }
    }

    if (semanticRef) {
      if (semanticRef.alias_to) {
        const target = commandMap[semanticRef.alias_to];
        if (target) {
          updatedMap[key] = { ...newSpec, ...target, description: `[Alias -> ${semanticRef.alias_to}] ${target.description || ''}` };
          continue;
        }
      }

      if (semanticRef.resolved_urls) {
        semanticRef.resolved_urls.forEach((ru: any, idx: number) => {
          const subKey = ru.cmd_name || (semanticRef.resolved_urls.length > 1 ? `${key}_v${idx + 1}` : key);
          const subSpec = JSON.parse(JSON.stringify(newSpec));
          subSpec.url = ru.url;
          if (ru.method) subSpec.method = ru.method;
          if (ru.payload) subSpec.payload = ru.payload;
          if (ru.description) subSpec.description = ru.description;
          else if (ru.condition) subSpec.description = `[Branch: ${ru.condition}] ${subSpec.description}`;
          
          subSpec.description = subSpec.description.replace(/Submits data to \[DYNAMIC.*?\]\.\s*/gi, 'Submits data. ');
          subSpec.description = subSpec.description.replace(/Retrieves data from \[DYNAMIC.*?\]\.\s*/gi, 'Retrieves data. ');
          subSpec.description = subSpec.description.replace(/\[DYNAMIC_.*?\]/g, ru.url);
          updatedMap[subKey] = subSpec;
        });
        continue;
      } else if (semanticRef.url) {
        newSpec.url = semanticRef.url;
      }
    }

    allSemantics.forEach(s => {
      if (s.api_enrichments && s.api_enrichments[key]) {
         const enrich = s.api_enrichments[key];
         if (enrich.description) newSpec.description = enrich.description;
         if (enrich.payload_fields && newSpec.params) {
            newSpec.params.forEach((p: any) => { if (enrich.payload_fields[p.name]) p.description = enrich.payload_fields[p.name]; });
         }
         if (enrich.payload_fields && newSpec.payload) {
            Object.keys(enrich.payload_fields).forEach(f => {
              if (newSpec.payload[f]) {
                if (typeof newSpec.payload[f] === 'string') newSpec.payload[f] = { type: newSpec.payload[f], description: enrich.payload_fields[f] };
                else newSpec.payload[f].description = enrich.payload_fields[f];
              }
            });
         }
      }
    });

    newSpec.description = newSpec.description.replace(/\[DYNAMIC_.*?\]/g, newSpec.url);
    updatedMap[key] = newSpec;
  }

  writeFileSync(mapPath, JSON.stringify(updatedMap, null, 2));
  console.log(`Resolver complete: Merged ${files.length} chunks into ${Object.keys(updatedMap).length} endpoints.`);
}

if (process.argv[1].includes('resolver.ts')) {
  const pPath = process.argv[2] || 'temp_repo';
  runResolver(pPath);
}
