import * as fs from 'fs/promises';
import { existsSync } from 'fs';
import * as path from 'path';
import { performGlobalRecon } from './recon';
import { performFullAudit } from './auditor';
import { synthesizeCommandMap } from './synthesis';
import { resolveSymbol } from './resolver';

/**
 * 4阶段完整工作流编排
 */
export async function runFullWorkflow(projectPath: string) {
  const auditResultsDir = path.join(projectPath, 'audit-results');
  if (!existsSync(auditResultsDir)) {
    await fs.mkdir(auditResultsDir, { recursive: true });
  }

  console.log('Phase 1: Global Reconnaissance...');
  const symbolTable = await performGlobalRecon(projectPath);
  await fs.writeFile(
    path.join(auditResultsDir, 'recon-report.json'), 
    JSON.stringify(symbolTable, null, 2)
  );

  console.log('Phase 2 & 3: Atomic Extraction & Symbol Resolution...');
  const apiMap = await performFullAudit(projectPath);
  
  const variableCollection: Record<string, string> = {};

  // 增强符号解析：为每个 endpoint 尝试解析相关的 TS 类型
  for (const endpoint of apiMap.endpoints) {
      const typesToResolve = new Set<string>();
      
      // 优先使用 AST 提取的类型注解
      if (endpoint.typeAnnotations) {
          endpoint.typeAnnotations.forEach(t => typesToResolve.add(t));
      }
      
      // 降级使用正则启发式 (以防 AST 未能覆盖复杂声明)
      const typeMatches = endpoint.snippet?.match(/: \s*([A-Z]\w+)/g);
      if (typeMatches) {
          typeMatches.forEach(match => typesToResolve.add(match.split(':')[1].trim()));
      }

      for (const typeName of typesToResolve) {
          if (!variableCollection[typeName]) {
              console.log(`  Resolving symbol: ${typeName}...`);
              const definition = await resolveSymbol(typeName, endpoint.file, projectPath);
              if (definition) {
                  variableCollection[typeName] = definition;
              }
          }
      }
  }

  await fs.writeFile(
    path.join(auditResultsDir, 'variable-collection.json'),
    JSON.stringify(variableCollection, null, 2)
  );

  console.log('Phase 4: Semantic Synthesis...');
  const commandMap = synthesizeCommandMap(apiMap, symbolTable, projectPath);
  
  console.log(`Workflow complete. Command map saved to ${path.join(auditResultsDir, 'command-map.json')}`);
  return commandMap;
}

if (process.argv[1].includes('workflow.ts')) {
    const projectPath = process.argv[2] || process.cwd();
    runFullWorkflow(projectPath).catch(err => {
        console.error('Workflow failed:', err);
        process.exit(1);
    });
}
