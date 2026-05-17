import { parse } from '@babel/parser';
import _traverse from '@babel/traverse';
import { ApiCallContext } from './types';

const traverse = (typeof _traverse === 'function' ? _traverse : (_traverse as any).default) as typeof _traverse;

/**
 * 识别可能的自定义请求客户端名称
 */
export function detectCustomClients(code: string): string[] {
  const clients = new Set<string>(['axios', 'fetch', 'api', 'http', 'request']);
  try {
    const ast = parse(code, { sourceType: 'module', plugins: ['typescript', 'jsx'] });
    traverse(ast, {
      ImportDeclaration(path) {
        const source = path.node.source.value;
        // 如果导入源包含 request, api, client, service 等关键词，将其导入的变量视为潜在客户端
        if (/request|api|client|service|http|socket/i.test(source)) {
          path.node.specifiers.forEach(s => {
            clients.add(s.local.name);
          });
        }
      },
      VariableDeclaration(path) {
        path.node.declarations.forEach(decl => {
          if (decl.init && decl.init.type === 'CallExpression') {
            const callee = decl.init.callee;
            // 捕捉 const client = createClient(...) 或 axios.create(...)
            if (
              (callee.type === 'Identifier' && /createClient|createApi|createService/i.test(callee.name)) ||
              (callee.type === 'MemberExpression' && callee.property.type === 'Identifier' && callee.property.name === 'create')
            ) {
              if (decl.id.type === 'Identifier') {
                clients.add(decl.id.name);
              }
            }
          }
        });
      }
    });
  } catch (e) {
    // 忽略解析错误
  }
  return Array.from(clients);
}

export function scanFile(code: string, filePath: string, customClients: string[] = []): ApiCallContext[] {
  let codeToParse = code;
  const knownClients = new Set([...['axios', 'fetch', 'api', 'http', 'request', 'socket'], ...customClients]);

  // Extract script from .vue or .svelte files
  if (filePath.endsWith('.vue') || filePath.endsWith('.svelte')) {
    const scriptMatches = Array.from(code.matchAll(/<script\b[^>]*>([\s\S]*?)<\/script>/g));
    if (scriptMatches.length > 0) {
      codeToParse = scriptMatches.map(m => m[1]).join('\n');
    } else {
      return []; // No script found
    }
  }

  try {
    const ast = parse(codeToParse, {
      sourceType: 'module',
      plugins: ['typescript', 'jsx']
    });

    const results: ApiCallContext[] = [];

    traverse(ast, {
      CallExpression(path) {
        const callee = path.node.callee;
        let isApiCall = false;
        let clientName = '';

        // Match client.xxx or client(...)
        if (callee.type === 'MemberExpression' && callee.object.type === 'Identifier' && knownClients.has(callee.object.name)) {
          isApiCall = true;
          clientName = callee.object.name;
        } else if (callee.type === 'Identifier' && knownClients.has(callee.name)) {
          isApiCall = true;
          clientName = callee.name;
        }

        if (isApiCall) {
          let method = 'GET';
          let url = '';

          // Try to extract method and URL from arguments
          if (callee.type === 'MemberExpression' && callee.property.type === 'Identifier') {
            const propertyName = callee.property.name;
            const lowerName = propertyName.toLowerCase();
            
            if (lowerName.includes('post')) method = 'POST';
            else if (lowerName.includes('put')) method = 'PUT';
            else if (lowerName.includes('delete')) method = 'DELETE';
            else if (lowerName.includes('patch')) method = 'PATCH';
            else if (lowerName.includes('get')) method = 'GET';
            else method = propertyName.toUpperCase(); // Fallback to raw property name
          }

          const args = path.node.arguments;
          let paramsRaw: string[] = [];
          if (args.length > 0) {
            paramsRaw = args.map((arg: any) => codeToParse.slice(arg.start, arg.end));
            const firstArg = args[0];
            if (firstArg.type === 'StringLiteral') {
              url = firstArg.value;
            } else if (firstArg.type === 'TemplateLiteral') {
              // Handle template literals: substitute placeholders with {name}
              url = firstArg.quasis.map((quasi, i) => {
                const value = quasi.value.raw;
                const expr = firstArg.expressions[i];
                if (expr) {
                  const exprCode = codeToParse.slice(expr.start!, expr.end!);
                  return value + `{${exprCode}}`;
                }
                return value;
              }).join('');
            } else if (firstArg.type === 'ObjectExpression') {
              // If first arg is an object (e.g., axios({ url: '...', method: 'POST' }))
              firstArg.properties.forEach(prop => {
                if (prop.type === 'ObjectProperty' && prop.key.type === 'Identifier') {
                  if (prop.key.name === 'url') {
                    if (prop.value.type === 'StringLiteral') {
                      url = prop.value.value;
                    } else if (prop.value.type === 'TemplateLiteral') {
                      url = (prop.value as any).quasis.map((quasi: any, i: number) => {
                        const value = quasi.value.raw;
                        const expr = (prop.value as any).expressions[i];
                        if (expr) {
                          const exprCode = codeToParse.slice(expr.start!, expr.end!);
                          return value + `{${exprCode}}`;
                        }
                        return value;
                      }).join('');
                    }
                  }
                  if (prop.key.name === 'method' && prop.value.type === 'StringLiteral') {
                    method = prop.value.value.toUpperCase();
                  }
                }
              });
            }
          }

          let typeAnnotations: string[] = [];
          if ((path.node as any).typeParameters && (path.node as any).typeParameters.type === 'TSTypeParameterInstantiation') {
            (path.node as any).typeParameters.params.forEach((param: any) => {
              if (param.type === 'TSTypeReference' && param.typeName.type === 'Identifier') {
                typeAnnotations.push(param.typeName.name);
              }
            });
          }
          if (path.parent.type === 'VariableDeclarator') {
            if (path.parent.id.type === 'Identifier' && (path.parent.id as any).typeAnnotation && (path.parent.id as any).typeAnnotation.type === 'TSTypeAnnotation') {
               const typeAnn = (path.parent.id as any).typeAnnotation.typeAnnotation;
               if (typeAnn.type === 'TSTypeReference' && typeAnn.typeName.type === 'Identifier') {
                  typeAnnotations.push(typeAnn.typeName.name);
               }
            }
          }

          results.push({
            file: filePath,
            line: callee.loc?.start.line || 0,
            expression: codeToParse.slice(path.node.start!, path.node.end!),
            method,
            url,
            imports: {},
            snippet: codeToParse.slice(path.node.start!, path.node.end!), // 使用完整表达式作为 snippet
            typeAnnotations,
            paramsRaw
          });
        }
      }
    });

    return results;
  } catch (err) {
    return [];
  }
}
