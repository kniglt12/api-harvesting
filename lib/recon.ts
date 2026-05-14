import * as fs from 'fs/promises';
import * as path from 'path';
import { glob } from 'glob';

/**
 * 全局符号表类型
 */
export interface SymbolTable {
  baseUrl: string;
  constants: Record<string, any>;
  types: Record<string, string>; // 存储类型定义的代码片段
  enums: Record<string, string[]>;
}

/**
 * 侦察引擎：建立项目的全局变量收集表
 */
export async function performGlobalRecon(projectPath: string): Promise<SymbolTable> {
  const table: SymbolTable = {
    baseUrl: '',
    constants: {},
    types: {},
    enums: {}
  };

  // 1. 动态寻找可能的配置和常量文件，不再硬编码 src/
  // 搜索常见的 config, constants, utils 目录，以及根目录下的 env 文件
  const reconFiles = await glob('**/{constants,config,types,models,interfaces,utils}/**/*.{ts,js}', { 
    cwd: projectPath,
    ignore: ['node_modules/**', 'dist/**', '.git/**']
  });
  const envFiles = await glob('.env*', { cwd: projectPath });

  const allFiles = [...reconFiles, ...envFiles];
  
  for (const file of allFiles) {
    const fullPath = path.join(projectPath, file);
    try {
      const code = await fs.readFile(fullPath, 'utf-8');
      
      // 1.1 环境变量风格 (VITE_xxx, process.env.xxx)
      const envMatches = code.matchAll(/(?:VITE_|PROCESS\.ENV\.)(\w*(?:URL|DOMAIN|ENDPOINT|API)\w*)\s*[=:]\s*['"`]?([^'"\s]+)['"`]?/gi);
      for (const match of envMatches) {
          table.constants[match[1]] = match[2];
          if (!table.baseUrl && match[2].startsWith('http')) table.baseUrl = match[2];
      }

      // 1.2 启发式提取 (BASE_URL, API_ROOT 等)
      if (code.includes('BASE_URL') || code.includes('DOMAIN') || code.includes('ENDPOINT')) {
        const match = code.match(/(?:BASE_URL|DOMAIN_BE|API_ENDPOINT|API_ROOT)\s*[:=]\s*['"`](.*?)['"`]/i);
        if (match && !table.baseUrl) table.baseUrl = match[1];
      }

      // 1.3 类型与枚举收集 (简单正则，后续可通过 resolver 强化)
      if (file.endsWith('.ts')) {
        // 枚举提取
        const enumMatches = code.matchAll(/export\s+enum\s+(\w+)\s*\{([^}]*)\}/g);
        for (const match of enumMatches) {
          const enumName = match[1];
          const enumValues = match[2].split(',').map(v => v.trim().split('=')[0].trim()).filter(v => v);
          table.enums[enumName] = enumValues;
        }

        // 简单接口/类型提取 (仅顶层)
        const typeMatches = code.matchAll(/export\s+(?:interface|type)\s+(\w+)/g);
        for (const match of typeMatches) {
          const typeName = match[1];
          // 记录出现的关键类型名称，具体的定义将在 workflow 阶段通过 resolver 深度解析
          table.types[typeName] = `Defined in ${file}`;
        }
      }
    } catch (err) {
      console.warn(`Could not read file ${file}:`, err);
    }
  }

  return table;
}
