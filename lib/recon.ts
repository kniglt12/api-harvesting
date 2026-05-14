import * as fs from 'fs/promises';
import * as path from 'path';
import { glob } from 'glob';
import { parse } from '@babel/parser';
import _traverse from '@babel/traverse';

const traverse = (typeof _traverse === 'function' ? _traverse : (_traverse as any).default) as typeof _traverse;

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

      // 1.3 类型与枚举收集 (使用 AST 替代正则，更加准确)
      if (file.endsWith('.ts') || file.endsWith('.tsx')) {
        try {
          const ast = parse(code, { sourceType: 'module', plugins: ['typescript', 'jsx'] });
          traverse(ast, {
            TSEnumDeclaration(p) {
              if (p.parent.type === 'ExportNamedDeclaration' || p.parent.type === 'ExportDefaultDeclaration') {
                const enumName = p.node.id.name;
                const enumValues = p.node.members.map(m => (m.id.type === 'Identifier' ? m.id.name : (m.id as any).value));
                table.enums[enumName] = enumValues;
              }
            },
            TSInterfaceDeclaration(p) {
              if (p.parent.type === 'ExportNamedDeclaration' || p.parent.type === 'ExportDefaultDeclaration') {
                table.types[p.node.id.name] = `Defined in ${file}`;
              }
            },
            TSTypeAliasDeclaration(p) {
              if (p.parent.type === 'ExportNamedDeclaration' || p.parent.type === 'ExportDefaultDeclaration') {
                table.types[p.node.id.name] = `Defined in ${file}`;
              }
            }
          });
        } catch (e) {
          // 忽略单个文件解析错误
        }
      }
    } catch (err) {
      console.warn(`Could not read file ${file}:`, err);
    }
  }

  return table;
}
