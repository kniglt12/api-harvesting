import * as fs from 'fs/promises';
import * as path from 'path';
import { glob } from 'glob';
import { scanFile, detectCustomClients } from './scanner';
import { harvestContext } from './harvester';
import { ApiMap } from './types';

/**
 * 核心审计工具：集成在 Skill 内部，支持全量扫描
 */
export async function performFullAudit(projectPath: string): Promise<ApiMap> {
  const files = await glob('**/*.{js,ts,jsx,tsx,vue}', { 
    cwd: projectPath, 
    ignore: ['**/node_modules/**', '**/dist/**', '**/build/**'] 
  });

  const apiMap: ApiMap = {
    globalConfig: {},
    endpoints: []
  };

  const customClients = new Set<string>();
  const fileCache = new Map<string, string>();

  // 第一遍扫描：发现所有潜在的自定义请求客户端并缓存文件
  console.log('  Detecting custom API clients...');
  for (const file of files) {
    const fullPath = path.join(projectPath, file);
    try {
      const code = await fs.readFile(fullPath, 'utf-8');
      fileCache.set(file, code);
      const detected = detectCustomClients(code);
      detected.forEach(c => customClients.add(c));
    } catch (err) {
      // 忽略单个文件读取错误
    }
  }

  const clientsArray = Array.from(customClients);
  console.log(`  Found potential clients: ${clientsArray.join(', ')}`);

  // 第二遍扫描：提取 API 调用
  for (const file of files) {
    try {
      const code = fileCache.get(file);
      if (!code) continue;
      const calls = scanFile(code, file, clientsArray);
      
      if (calls.length > 0) {
        const context = harvestContext(code);
        if (context.hasInterceptors) {
          apiMap.globalConfig.authStrategy = 'Interceptors Detected';
        }
        for (const call of calls) {
          const lines = code.split('\n');
          const startLine = Math.max(0, call.line - 10);
          const endLine = Math.min(lines.length, call.line + 10);
          const snippet = lines.slice(startLine, endLine).join('\n');
          
          apiMap.endpoints.push({ 
            ...call, 
            snippet,
            endLine: call.line + (call.expression.split('\n').length - 1)
          });
        }
      }
    } catch (err: any) {
      console.error(`Error parsing file ${file}:`, err.message);
    }
  }
  return apiMap;
}
