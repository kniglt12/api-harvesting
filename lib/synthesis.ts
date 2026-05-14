import * as fs from 'fs';
import * as path from 'path';
import { ParamMeta } from './types';

export interface CommandSpec {
  url: string;
  method: string;
  params: ParamMeta[];
  description: string;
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
      if (urlMatch) url = urlMatch[1];
    }

    if (!url) return;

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

    // 提取函数签名中的参数 (更稳健的正则，支持箭头函数)
    const paramsMatch = ep.snippet.match(/(?:export async function \w+|const \w+ = async|export const \w+ =)\s*\(([\s\S]*?)\)/);
    const paramsRaw = paramsMatch ? paramsMatch[1].split(',').filter((s: string) => s.trim()) : [];
    const params: ParamMeta[] = paramsRaw.map((p: string) => {
      const parts = p.split(':').map((s: string) => s.trim());
      const name = parts[0].replace(/[{} ]/g, ''); // 处理解构的情况，虽然这里可能需要更复杂的逻辑
      
      let location: 'path' | 'body' | 'query' = 'query';
      if (url.includes(`{${name}}`) || url.includes(`:${name}`)) {
          location = 'path';
      } else if (['POST', 'PUT', 'PATCH'].includes(method)) {
          location = 'body';
      } else {
          location = 'query';
      }

      return { 
        name, 
        type: parts[1] || 'any',
        location,
        description: `[AI Placeholder] Inferred parameter ${name} for ${method} request`
      };
    });

    map[cmdName] = {
      url,
      method,
      params,
      description: `[AI Placeholder] ${method} request to ${url}`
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
