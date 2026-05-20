import * as fs from 'fs';
import * as path from 'path';

const projectPath = process.argv[2] || 'temp_repo';
const mapPath = path.join(projectPath, 'audit-results', 'command-map.json');
const outputPath = path.join(projectPath, 'audit-results', 'FINAL_AI_ANALYZED_MANUAL.md');

if (!fs.existsSync(mapPath)) {
  console.error('command-map.json not found.');
  process.exit(1);
}

const map = JSON.parse(fs.readFileSync(mapPath, 'utf8'));

let md = '# API Manual\n\n';
md += '本手册由 `api-harvesting` 工具通过静态代码分析、AST 提取及 AI 语义综合自动生成。\n\n';

md += '## 调用方式 (CLI)\n';
md += '```bash\nnpx tsx scripts/cli.ts <cmd_name> [key=value] [key:=json]\n```\n\n';

md += '## 核心接口列表\n\n';

for (const [key, spec] of Object.entries(map) as [string, any][]) {
  md += `### ${key}\n`;
  md += `- **描述**: ${spec.description || '无'}\n`;
  md += `- **URL**: \`${spec.method} ${spec.url}\`\n`;
  
  if (spec.params && spec.params.length > 0) {
    md += `- **参数 (Path/Query)**:\n`;
    spec.params.forEach((p: any) => {
      md += `  - \`${p.name}\` (${p.type}): ${p.description}\n`;
    });
  }

  if (spec.payload) {
    md += `- **请求体 (Payload)**:\n`;
    md += '  ```json\n';
    md += JSON.stringify(spec.payload, null, 2) + '\n';
    md += '  ```\n';
  }

  md += `- **源码溯源**: \`${spec.sourceFile}\` (Line ${spec.lineNumber})\n\n`;
}

fs.writeFileSync(outputPath, md);
console.log(`Manual generated at ${outputPath}`);
