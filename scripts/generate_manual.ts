import * as fs from 'fs';
import * as path from 'path';

const projectPath = process.argv[2] || process.cwd();
const mapPath = path.join(projectPath, 'audit-results', 'command-map.json');
const outputPath = path.join(projectPath, 'audit-results', 'FINAL_AI_ANALYZED_MANUAL.md');

if (!fs.existsSync(mapPath)) {
  console.error('command-map.json not found. Run workflow first.');
  process.exit(1);
}

const apiMap = JSON.parse(fs.readFileSync(mapPath, 'utf8'));

let md = '# API Manual\n\n';
md += '本手册由 `api-harvesting` 工具通过两层架构（宽匹配扫描 + AI 精读）自动生成。\n\n';

md += '## 统计\n';
md += `- 已解析接口: ${(apiMap.resolved || []).length}\n`;
md += `- 待 AI 解析: ${(apiMap.unresolved || []).length}\n\n`;

md += '## 调用方式 (CLI)\n';
md += '```bash\nnpx tsx scripts/cli.ts <cmd_name> [key=value] [key:=json]\n```\n\n';

md += '## 已解析接口\n\n';

for (const spec of (apiMap.resolved || [])) {
  const key = spec.description?.slice(0, 60) || `${spec.method} ${spec.url}`;
  md += `### ${spec.method} ${spec.url}\n`;
  md += `- **描述**: ${spec.description || '无'}\n`;
  md += `- **来源**: \`${spec.sourceFile}\` (Line ${spec.lineNumber})\n`;

  if (spec.params && spec.params.length > 0) {
    md += `- **参数 (Path/Query)**:\n`;
    for (const p of spec.params) {
      md += `  - \`${p.name}\` (${p.type}, ${p.location}): ${p.description}\n`;
    }
  }

  if (spec.payload) {
    md += `- **请求体 (Payload)**:\n`;
    md += '  ```json\n';
    md += JSON.stringify(spec.payload, null, 2) + '\n';
    md += '  ```\n';
  }
  md += '\n';
}

if ((apiMap.unresolved || []).length > 0) {
  md += '## 待 AI 解析的接口\n\n';
  md += '以下接口由宽匹配规则捕获，但 URL 未能静态确定，需 AI 精读源码后补全。\n\n';

  for (const spec of apiMap.unresolved) {
    md += `### \`${spec.method || '?'} ${spec.url}\`\n`;
    md += `- **原因**: ${spec.description}\n`;
    md += `- **来源**: \`${spec.sourceFile}\` (Line ${spec.lineNumber})\n\n`;
  }
}

fs.writeFileSync(outputPath, md);
console.log(`Manual generated at ${outputPath}`);
