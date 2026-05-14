import * as fs from 'fs/promises';
import { existsSync, lstatSync } from 'fs';
import * as path from 'path';
import { parse } from '@babel/parser';
import _traverse from '@babel/traverse';

const traverse = (typeof _traverse === 'function' ? _traverse : (_traverse as any).default) as typeof _traverse;

export async function resolveSymbol(
  symbolName: string, 
  filePath: string, 
  projectRoot: string, 
  aliasMap: Record<string, string> = { '@': 'src', '$lib': 'src/lib', '$app': 'src/app' },
  visited = new Set<string>()
): Promise<string> {
  const absolutePath = path.isAbsolute(filePath) ? filePath : path.resolve(projectRoot, filePath);
  
  if (visited.has(`${symbolName}@${absolutePath}`)) return '';
  visited.add(`${symbolName}@${absolutePath}`);

  if (!existsSync(absolutePath) || lstatSync(absolutePath).isDirectory()) return '';

  try {
    const code = await fs.readFile(absolutePath, 'utf-8');
    const ast = parse(code, { sourceType: 'module', plugins: ['typescript', 'jsx'] });
    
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
      for (const [alias, replacement] of Object.entries(aliasMap)) {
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
                  const result = await resolveSymbol(symbolName, tryPath, projectRoot, aliasMap, visited);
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
