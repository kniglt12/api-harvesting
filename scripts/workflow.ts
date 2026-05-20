import * as fs from 'fs/promises';
import { existsSync } from 'fs';
import * as path from 'path';
import { performIntegratedScan } from './integrated_scanner';
import { synthesizeCommandMap } from './synthesis';
import { resolveSymbol } from './resolver';

/**
 * 两层架构工作流
 * 阶段 1：宽匹配扫描 → resolved + unresolved
 * 阶段 2：AI 精读 unresolved（变量解析 + 语义增强）
 */
export async function runFullWorkflow(projectPath: string) {
  const auditResultsDir = path.join(projectPath, 'audit-results');
  if (!existsSync(auditResultsDir)) {
    await fs.mkdir(auditResultsDir, { recursive: true });
  }

  console.log('=== Phase 1: Wide-match Scan (5 rules) ===');
  const scanResult = await performIntegratedScan(projectPath);

  await fs.writeFile(
    path.join(auditResultsDir, 'recon-report.json'),
    JSON.stringify(scanResult.symbolTable, null, 2)
  );

  console.log(`  Resolved: ${scanResult.stats.resolvedCount}`);
  console.log(`  Unresolved: ${scanResult.stats.unresolvedCount}`);
  console.log(`  Failed files: ${scanResult.stats.filesFailed}`);

  // 保存原始扫描结果供 AI 分析
  await fs.writeFile(
    path.join(auditResultsDir, 'scan-resolved.json'),
    JSON.stringify(scanResult.resolved, null, 2)
  );
  await fs.writeFile(
    path.join(auditResultsDir, 'scan-unresolved.json'),
    JSON.stringify(scanResult.unresolved, null, 2)
  );

  console.log('=== Phase 2: Symbol Resolution ===');
  const variableCollection: Record<string, string> = {};

  for (const entry of scanResult.resolved) {
    const typesToResolve = new Set<string>();
    if (entry.typeAnnotations) {
      entry.typeAnnotations.forEach(t => typesToResolve.add(t));
    }

    for (const typeName of typesToResolve) {
      if (!variableCollection[typeName]) {
        const definition = await resolveSymbol(typeName, entry.sourceFile, projectPath);
        if (definition) variableCollection[typeName] = definition;
      }
    }
  }

  await fs.writeFile(
    path.join(auditResultsDir, 'variable-collection.json'),
    JSON.stringify(variableCollection, null, 2)
  );

  console.log('=== Phase 3: Semantic Synthesis ===');
  const apiMap = synthesizeCommandMap(scanResult, projectPath);

  const outputPath = path.join(auditResultsDir, 'command-map.json');
  await fs.mkdir(path.dirname(outputPath), { recursive: true });
  await fs.writeFile(outputPath, JSON.stringify(apiMap, null, 2));

  console.log(`Workflow complete.`);
  console.log(`  Resolved endpoints: ${apiMap.resolved.length}`);
  console.log(`  Unresolved endpoints (need AI): ${apiMap.unresolved.length}`);
  console.log(`  Output: ${outputPath}`);

  return apiMap;
}

if (process.argv[1].includes('workflow.ts')) {
  const projectPath = process.argv[2] || process.cwd();
  runFullWorkflow(projectPath).catch(err => {
    console.error('Workflow failed:', err);
    process.exit(1);
  });
}
