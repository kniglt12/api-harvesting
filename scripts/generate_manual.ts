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
      let typeDesc = p.type;
      if (p.values && p.values.length > 0) {
        typeDesc += ` — 可选值: \`${p.values.join('` | `')}\``;
      }
      md += `  - \`${p.name}\` (${typeDesc}, ${p.location}): ${p.description}\n`;
    }
  }

  // Payload 显示
  const payloadFields: Record<string, any> = spec.payload || {};
  const source = payloadFields._source;
  const hasRealFields = Object.entries(payloadFields).some(([k]) => !k.startsWith('_') && k !== 'description');

  if (source === 'toggle-action' || payloadFields._empty) {
    // Toggle/action 操作，无实际 payload
    const note = payloadFields.description ? ` (${payloadFields.description})` : '';
    md += `- **请求体 (Payload)**: 无请求体 — toggle 操作，由 URL + method 确定行为${note}\n`;
  } else if (source === 'traced-variable') {
    // AI 追踪到的变量构造
    const varName = payloadFields._variableName || 'unknown';
    const serialized = payloadFields._serialized || '';
    md += `- **请求体 (Payload)**: 由变量 \`${varName}\` 传入`;
    if (serialized) md += ` (来源: ${serialized})`;
    if (payloadFields.description) md += ` — ${payloadFields.description}`;
    md += '\n';
    if (hasRealFields) {
      for (const [key, field] of Object.entries(payloadFields) as [string, any][]) {
        if (key.startsWith('_') || key === 'description') continue;
        let typeDesc = field.type || 'any';
        if (field.values && field.values.length > 0) {
          typeDesc += ` — 可选值: \`${field.values.join('` | `')}\``;
        }
        const required = field.required !== false ? '必填' : '可选';
        md += `  - \`${key}\` (${typeDesc}, ${required}): ${field.description || ''}\n`;
      }
    }
  } else if (hasRealFields) {
    md += `- **请求体 (Payload)**:\n`;
    for (const [key, field] of Object.entries(payloadFields) as [string, any][]) {
      if (key.startsWith('_') || key === 'description') continue;
      let typeDesc = field.type || 'any';
      if (field.values && field.values.length > 0) {
        typeDesc += ` — 可选值: \`${field.values.join('` | `')}\``;
      }
      const required = field.required !== false ? '必填' : '可选';
      md += `  - \`${key}\` (${typeDesc}, ${required}): ${field.description || ''}\n`;
    }
  } else if (payloadFields._type) {
    // 仅有类型名，无法展开字段结构
    md += `- **请求体 (Payload)**: ${payloadFields._type}\n`;
  } else if (['POST', 'PUT', 'PATCH'].includes(spec.method)) {
    md += `- **请求体 (Payload)**: 无请求体（操作仅依赖 URL 路径参数）\n`;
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
