import * as fs from 'fs';
import * as path from 'path';
import { ParamMeta } from './types';

export interface CommandSpec {
  url: string;
  method: string;
  params: ParamMeta[];
  description: string;
  sourceFile?: string;
  lineNumber?: number;
  snippet?: string;
}

/**
 * 通用语义合成器：将审计产物转化为可执行指令集
 */
export function synthesizeCommandMap(auditData: any, symbolMap: any, projectPath: string): Record<string, CommandSpec> {
  const map: Record<string, CommandSpec> = {};

  auditData.endpoints.forEach((ep: any) => {
    let url = ep.url;
    let method = ep.method || 'GET';

    if (!url) {
      const urlMatch = ep.expression.match(/url:\s*['"`](.*?)['"`]/);
      if (urlMatch) {
        url = urlMatch[1];
      } else {
        // [AI 驱动修复] 如果 URL 是变量或三元表达式，不要丢弃！
        // 标记为动态 URL，并将整个 Snippet 交给阶段 3/4 的 AI 去溯源分析。
        url = `[DYNAMIC_${path.basename(ep.file)}_L${ep.line}]`;
      }
    }

    if (!ep.method) {
        const methodMatch = ep.expression.match(/method:\s*['"](\w+)['"]/);
        if (methodMatch) method = methodMatch[1].toUpperCase();
    }
    
    // 通用语义命名算法：基于路径片段提取
    const pathParts = url.split('/').filter((p: string) => p && !p.includes('{') && !p.includes('$') && !p.startsWith(':'));
    const prefix = pathParts[0] || 'api';
    let suffix = pathParts[pathParts.length - 1] || (method === 'GET' ? 'list' : 'create');
    
    // 如果后缀和前缀相同，尝试增加动词以区分
    if (suffix === prefix || pathParts.length === 1) {
        const verbMap: Record<string, string> = {
            'GET': 'get',
            'POST': 'post',
            'PUT': 'put',
            'PATCH': 'patch',
            'DELETE': 'delete'
        };
        suffix = verbMap[method] || 'call';
    }

    // 处理像 postFormData 这样的自定义方法
    if (ep.expression.includes('postFormData')) {
        suffix = 'postFormData';
    }

    const cmdName = `${prefix}.${suffix}`.toLowerCase().replace(/[^a-z0-9.]/g, '');

    const params: ParamMeta[] = [];
    
    // Add path parameters parsed from the URL string
    const pathVars = url.match(/\{([a-zA-Z0-9_.]+)\}/g);
    if (pathVars) {
        pathVars.forEach((pv: string) => {
            const name = pv.replace(/[{}]/g, '');
            params.push({
                name,
                type: 'string',
                location: 'path',
                description: `Path parameter ${name}`
            });
        });
    }

    if (ep.paramsRaw && ep.paramsRaw.length > 0) {
        const firstArg = ep.paramsRaw[0];
        
        // If it's a config object like { url, method, data, params }
        if (firstArg.trim().startsWith('{')) {
            const dataMatch = firstArg.match(/data:\s*(\w+)/);
            if (dataMatch && ['POST', 'PUT', 'PATCH'].includes(method)) {
                params.push({
                    name: 'payload',
                    type: 'any',
                    location: 'body',
                    description: `Payload: ${dataMatch[1]}`
                });
            }
            const queryMatch = firstArg.match(/params:\s*(\w+)/);
            if (queryMatch) {
                params.push({
                    name: 'query',
                    type: 'any',
                    location: 'query',
                    description: `Query/Config: ${queryMatch[1]}`
                });
            }
        } else if (ep.paramsRaw.length > 1) {
            // Traditional positional arguments
            const payloadArg = ep.paramsRaw[1];
            if (['POST', 'PUT', 'PATCH', 'EMIT'].includes(method)) {
                params.push({
                    name: 'payload',
                    type: 'any',
                    location: 'body',
                    description: `Payload: ${payloadArg}`
                });
            } else if (method === 'GET' && payloadArg) {
                params.push({
                    name: 'query',
                    type: 'any',
                    location: 'query',
                    description: `Query/Config: ${payloadArg}`
                });
            }
        }
    }

    // Generate a better description
    let humanReadableMethod = method === 'EMIT' ? 'Socket Event' : `${method} API`;
    let descAction = 'Executes';
    if (method === 'GET') descAction = 'Retrieves data from';
    if (method === 'POST') descAction = 'Submits data to';
    if (method === 'PUT' || method === 'PATCH') descAction = 'Updates data at';
    if (method === 'DELETE') descAction = 'Deletes data at';
    if (method === 'EMIT') descAction = 'Emits WebSocket event to';

    const description = `${descAction} ${url}. Type: ${humanReadableMethod}. ${params.length > 0 ? `Requires ${params.length} parameter(s).` : 'No parameters required.'}`;

    map[cmdName] = {
      url,
      method,
      params,
      description,
      sourceFile: ep.file,
      lineNumber: ep.line,
      snippet: ep.snippet
    };
  });

  // 保存到 audit-results/command-map.json
  const outputPath = path.join(projectPath, 'audit-results', 'command-map.json');
  if (!fs.existsSync(path.dirname(outputPath))) {
    fs.mkdirSync(path.dirname(outputPath), { recursive: true });
  }
  fs.writeFileSync(outputPath, JSON.stringify(map, null, 2));

  return map;
}
