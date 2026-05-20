import * as fs from 'fs';
import * as path from 'path';

/**
 * 将 unresolved 条目切分为 AI 可处理的 JSON 小块
 * 每个块附带完整的 import 映射和代码 snippet，供 AI 做跨文件追踪
 */
export function prepareAgentChunks(projectPath: string, chunkSize: number = 20) {
  const mapPath = path.join(projectPath, 'audit-results', 'command-map.json');
  if (!fs.existsSync(mapPath)) {
    console.error(`Error: ${mapPath} not found. Run workflow first.`);
    process.exit(1);
  }

  const apiMap = JSON.parse(fs.readFileSync(mapPath, 'utf8'));
  const unresolved = apiMap.unresolved || [];

  if (unresolved.length === 0) {
    console.log('No unresolved entries to chunk.');
    return;
  }

  const resolvedCount = (apiMap.resolved || []).length;
  console.log(`Resolved: ${resolvedCount}, Unresolved to analyze: ${unresolved.length}`);

  const semanticsDir = path.join(projectPath, 'audit-results', 'resolved_semantics');
  if (!fs.existsSync(semanticsDir)) {
    fs.mkdirSync(semanticsDir, { recursive: true });
  }

  // 清理旧 chunks
  fs.readdirSync(semanticsDir).forEach(file => {
    fs.unlinkSync(path.join(semanticsDir, file));
  });

  let chunkCount = 0;
  for (let i = 0; i < unresolved.length; i += chunkSize) {
    chunkCount++;
    const chunk = unresolved.slice(i, i + chunkSize);
    const chunkPath = path.join(semanticsDir, `chunk_${chunkCount}.json`);
    fs.writeFileSync(chunkPath, JSON.stringify({
      chunk_index: chunkCount,
      total_chunks: Math.ceil(unresolved.length / chunkSize),
      items: chunk.map((entry: any, idx: number) => ({
        id: `unresolved_${i + idx + 1}`,
        reason: entry.reason || 'unknown',
        expression: entry.expression,
        tentative_url: entry.url,
        method: entry.method,
        sourceFile: entry.sourceFile,
        lineNumber: entry.lineNumber,
        snippet: entry.snippet,
        description: entry.description,
        payloadType: entry.payload?._type || null,
        payloadSource: entry.payload?._source || null,
      })),
      instructions: `
对以上 ${chunk.length} 个未解析的 API 调用，请逐一分析：
1. 根据 sourceFile 和 snippet 理解调用上下文
2. 如果需要，读取相关的源文件追踪变量/函数定义
3. 对每个条目，输出：
   - resolved_url: 解析后的真实 URL（如果可确定）
   - method: HTTP 方法
   - description: 业务语义描述
   - alias_to: 如果这只是对已解析接口的调用，标记关联
`,
    }, null, 2));
  }

  console.log(`Split ${unresolved.length} unresolved entries into ${chunkCount} chunks.`);
  console.log(`AI should read chunks from: ${semanticsDir}/`);
}

if (process.argv[1].includes('prepare_agent_chunks.ts')) {
  const args = process.argv.slice(2);
  if (args.length === 0) {
    console.log('Usage: npx tsx scripts/prepare_agent_chunks.ts <target_project_path>');
    process.exit(1);
  }
  prepareAgentChunks(args[0]);
}
