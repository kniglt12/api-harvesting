import * as fs from 'fs/promises';
import { existsSync } from 'fs';
import * as path from 'path';
import { performIntegratedScan } from './integrated_scanner';
import { synthesizeCommandMap } from './synthesis';
import { resolveSymbol } from './resolver';

/**
 * 优化后的集成工作流：Phase 1 & 2 合并
 */
export async function runFullWorkflow(projectPath: string) {
  const auditResultsDir = path.join(projectPath, 'audit-results');
  if (!existsSync(auditResultsDir)) {
    await fs.mkdir(auditResultsDir, { recursive: true });
  }

  console.log('Phase 1 & 2: Integrated Single-Pass Scan (Recon + Extraction)...');
  const { apiMap, symbolTable } = await performIntegratedScan(projectPath);

  await fs.writeFile(
    path.join(auditResultsDir, 'recon-report.json'), 
    JSON.stringify(symbolTable, null, 2)
  );

  console.log('Phase 3: Symbol Resolution & Type Extraction...');
  const variableCollection: Record<string, string> = {};

  for (const endpoint of apiMap.endpoints) {
      const typesToResolve = new Set<string>();
      if (endpoint.typeAnnotations) {
          endpoint.typeAnnotations.forEach(t => typesToResolve.add(t));
      }
      
      for (const typeName of typesToResolve) {
          if (!variableCollection[typeName]) {
              const definition = await resolveSymbol(typeName, endpoint.file, projectPath);
              if (definition) variableCollection[typeName] = definition;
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
