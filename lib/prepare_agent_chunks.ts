import * as fs from 'fs';
import * as path from 'path';

/**
 * 将生成的 command-map.json 切分为适合 Agent 一次性阅读并独立分析的 JSON 小块
 */
export function prepareAgentChunks(projectPath: string, chunkSize: number = 50) {
  const mapPath = path.join(projectPath, 'audit-results', 'command-map.json');
  if (!fs.existsSync(mapPath)) {
    console.error(`Error: ${mapPath} not found.`);
    process.exit(1);
  }

  const map = JSON.parse(fs.readFileSync(mapPath, 'utf8'));
  const entries = Object.entries(map);
  const total = entries.length;

  const chunksDir = path.join(projectPath, 'audit-results', 'chunks');
  if (!fs.existsSync(chunksDir)) {
    fs.mkdirSync(chunksDir, { recursive: true });
  }

  // 清理可能存在的旧 chunks
  fs.readdirSync(chunksDir).forEach(file => {
    fs.unlinkSync(path.join(chunksDir, file));
  });

  let chunkCount = 0;
  for (let i = 0; i < total; i += chunkSize) {
    chunkCount++;
    const chunkEntries = entries.slice(i, i + chunkSize);
    const chunkObj = Object.fromEntries(chunkEntries);
    const chunkPath = path.join(chunksDir, `chunk_${chunkCount}.json`);
    fs.writeFileSync(chunkPath, JSON.stringify(chunkObj, null, 2));
  }

  console.log(`Successfully split ${total} endpoints into ${chunkCount} chunks.`);
  console.log(`Agent should now iteratively read ${chunksDir}/chunk_X.json and perform semantic analysis.`);
}

const args = process.argv.slice(2);
if (args.length === 0) {
  console.log('Usage: npx tsx lib/prepare_agent_chunks.ts <target_project_path>');
  process.exit(1);
}

prepareAgentChunks(args[0]);
