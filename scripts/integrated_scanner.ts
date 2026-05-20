import * as fs from 'fs/promises';
import * as path from 'path';
import { glob } from 'glob';
import { parse } from '@babel/parser';
import _traverse from '@babel/traverse';
import { ApiCallContext, ApiMap, SymbolTable } from './types';

const traverse = (typeof _traverse === 'function' ? _traverse : (_traverse as any).default) as typeof _traverse;

/**
 * 集成扫描器：单次遍历完成符号表收集与 API 提取
 */
export async function performIntegratedScan(projectPath: string): Promise<{ apiMap: ApiMap, symbolTable: SymbolTable }> {
  const files = await glob('**/*.{js,ts,jsx,tsx,vue}', { 
    cwd: projectPath, 
    ignore: ['**/node_modules/**', '**/dist/**', '**/build/**', '**/audit-results/**'] 
  });

  const symbolTable: SymbolTable = {
    baseUrl: '',
    constants: {},
    types: {},
    enums: {}
  };

  const apiMap: ApiMap = {
    globalConfig: {},
    endpoints: []
  };

  console.log(`  Scanning ${files.length} files...`);

  for (const file of files) {
    const fullPath = path.join(projectPath, file);
    try {
      let code = await fs.readFile(fullPath, 'utf-8');
      let codeToParse = code;

      // 处理 Vue 文件
      if (file.endsWith('.vue')) {
        const scriptMatches = Array.from(code.matchAll(/<script\b[^>]*>([\s\S]*?)<\/script>/g));
        codeToParse = scriptMatches.map(m => m[1]).join('\n');
      }

      if (!codeToParse.trim()) continue;

      const ast = parse(codeToParse, {
        sourceType: 'module',
        plugins: ['typescript', 'jsx']
      });

      // 局部上下文
      const localClients = new Set<string>(['axios', 'fetch', 'api', 'http', 'request']);

      traverse(ast, {
        // --- 1. 符号与环境侦察 (Recon) ---
        ImportDeclaration(p) {
          const source = p.node.source.value;
          if (/request|api|client|service|http|socket/i.test(source)) {
            p.node.specifiers.forEach(s => localClients.add(s.local.name));
          }
        },
        TSEnumDeclaration(p) {
          const enumName = p.node.id.name;
          const enumValues = p.node.members.map(m => (m.id.type === 'Identifier' ? m.id.name : (m.id as any).value));
          symbolTable.enums[enumName] = enumValues;
        },
        TSInterfaceDeclaration(p) {
          symbolTable.types[p.node.id.name] = `Defined in ${file}`;
        },
        TSTypeAliasDeclaration(p) {
          symbolTable.types[p.node.id.name] = `Defined in ${file}`;
        },
        VariableDeclarator(p) {
            // 环境变量与常量
            if (p.node.id.type === 'Identifier') {
                const name = p.node.id.name;
                if (/BASE_URL|DOMAIN|ENDPOINT|API_ROOT/i.test(name) && p.node.init?.type === 'StringLiteral') {
                    symbolTable.constants[name] = p.node.init.value;
                    if (!symbolTable.baseUrl && p.node.init.value.startsWith('http')) {
                        symbolTable.baseUrl = p.node.init.value;
                    }
                }
            }
        },

        // --- 2. API 提取 (Extraction) ---
        CallExpression(p) {
          const callee = p.node.callee;
          let isApiCall = false;
          let clientName = '';

          if (callee.type === 'MemberExpression' && callee.object.type === 'Identifier' && localClients.has(callee.object.name)) {
            isApiCall = true;
            clientName = callee.object.name;
          } else if (callee.type === 'Identifier' && localClients.has(callee.name)) {
            isApiCall = true;
            clientName = callee.name;
          }

          if (isApiCall) {
            let method = 'GET';
            let url = '';

            if (callee.type === 'MemberExpression' && callee.property.type === 'Identifier') {
                const propertyName = callee.property.name;
                const lowerName = propertyName.toLowerCase();
                if (lowerName.includes('post')) method = 'POST';
                else if (lowerName.includes('put')) method = 'PUT';
                else if (lowerName.includes('delete')) method = 'DELETE';
                else if (lowerName.includes('patch')) method = 'PATCH';
                else if (lowerName.includes('get')) method = 'GET';
                else method = propertyName.toUpperCase();
            }

            const args = p.node.arguments;
            const paramsRaw = args.map((arg: any) => codeToParse.slice(arg.start, arg.end));

            if (args.length > 0) {
              const firstArg = args[0];
              if (firstArg.type === 'StringLiteral') url = firstArg.value;
              else if (firstArg.type === 'TemplateLiteral') {
                url = firstArg.quasis.map((quasi, i) => {
                  const value = quasi.value.raw;
                  const expr = firstArg.expressions[i];
                  return expr ? value + `{${codeToParse.slice(expr.start!, expr.end!)}}` : value;
                }).join('');
              } else if (firstArg.type === 'ObjectExpression') {
                firstArg.properties.forEach(prop => {
                  if (prop.type === 'ObjectProperty' && prop.key.type === 'Identifier') {
                    if (prop.key.name === 'url' && prop.value.type === 'StringLiteral') url = prop.value.value;
                    if (prop.key.name === 'method' && prop.value.type === 'StringLiteral') method = prop.value.value.toUpperCase();
                  }
                });
              }
            }

            const typeAnnotations: string[] = [];
            if ((p.node as any).typeParameters?.params) {
              (p.node as any).typeParameters.params.forEach((t: any) => {
                if (t.typeName?.name) typeAnnotations.push(t.typeName.name);
              });
            }

            const lines = codeToParse.split('\n');
            const startLine = Math.max(0, p.node.loc!.start.line - 5);
            const endLine = Math.min(lines.length, p.node.loc!.end.line + 5);
            const snippet = lines.slice(startLine, endLine).join('\n');

            apiMap.endpoints.push({
              file,
              line: p.node.loc!.start.line,
              expression: codeToParse.slice(p.node.start!, p.node.end!),
              method,
              url,
              snippet,
              typeAnnotations,
              paramsRaw,
              imports: {}
            });
          }
        }
      });

      // 额外捕捉环境变量 (Regex 作为补充)
      const envMatches = code.matchAll(/(?:VITE_|PROCESS\.ENV\.)(\w*(?:URL|DOMAIN|ENDPOINT|API)\w*)\s*[=:]\s*['"`]?([^'"\s]+)['"`]?/gi);
      for (const match of envMatches) {
          symbolTable.constants[match[1]] = match[2];
          if (!symbolTable.baseUrl && match[2].startsWith('http')) symbolTable.baseUrl = match[2];
      }

    } catch (err) {
      console.warn(`    Failed to parse ${file}:`, err);
    }
  }

  return { apiMap, symbolTable };
}
