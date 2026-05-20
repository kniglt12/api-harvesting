import { executeApi } from './executor';
import * as fs from 'fs';
import * as path from 'path';

/**
 * CLI 参数解析器和映射器
 */

export function parseArgs(argv: string[]) {
  const cmd = argv[0]?.startsWith('--') ? undefined : argv[0];
  const args: Record<string, any> = {};
  const options: string[] = [];

  const startIdx = cmd ? 1 : 0;

  for (let i = startIdx; i < argv.length; i++) {
    const arg = argv[i];
    if (arg.startsWith('--')) {
      options.push(arg);
    } else if (arg.includes(':=')) {
      const [key, ...valueParts] = arg.split(':=');
      const value = valueParts.join(':=');
      try {
        args[key] = JSON.parse(value);
      } catch (e) {
        throw new Error(`Invalid JSON for parameter ${key}: ${value}`);
      }
    } else if (arg.includes('=')) {
      const [key, ...valueParts] = arg.split('=');
      const value = valueParts.join('=');
      args[key] = value;
    }
  }

  return { cmd, args, options };
}

/**
 * CLI 运行器：处理 --list, --help 和命令执行
 * 支持新的 command-map 格式: { globalConfig, resolved[], unresolved[] }
 */
export async function runCli(
  argv: string[],
  commandMap: any,
  config: { baseUrl: string; cookie?: string },
  executor = executeApi
) {
  const { cmd, args, options } = parseArgs(argv);

  const resolved = commandMap.resolved || [];
  const resolvedMap: Record<string, any> = {};
  for (const entry of resolved) {
    const name = `${entry.method}_${entry.url}`.replace(/[{}]/g, '').replace(/[/:]/g, '_');
    resolvedMap[name] = entry;
  }

  if (options.includes('--list')) {
    console.log('Available commands:');
    console.log('Index | Method | URL | Description');
    console.log('-----|--------|-----|-----------');
    resolved.forEach((entry: any, i: number) => {
      const url = entry.url || '';
      const desc = (entry.description || '').slice(0, 50);
      console.log(`${i} | ${entry.method} | ${url} | ${desc}`);
    });
    return;
  }

  if (!cmd) {
    console.log('Usage: npx tsx scripts/cli.ts <cmd_name_or_index> [key=value] [key:=json] [--options]');
    console.log('       npx tsx scripts/cli.ts --list');
    console.log('       npx tsx scripts/cli.ts <index> --help');
    return;
  }

  // 按名称、索引或 URL 片段查找
  let spec = resolvedMap[cmd] || resolved[parseInt(cmd)] || resolved.find((e: any) =>
    e.url?.includes(cmd) || e.description?.includes(cmd)
  );

  if (!spec) {
    const matches = resolved.filter((e: any) =>
      e.url?.toLowerCase().includes(cmd.toLowerCase())
    );
    if (matches.length === 1) {
      spec = matches[0];
    } else if (matches.length > 1) {
      console.log(`Multiple matches for "${cmd}":`);
      matches.forEach((m: any) => console.log(`  ${m.method} ${m.url} - ${m.description || ''}`));
      return;
    }
  }

  if (options.includes('--help')) {
    if (spec) {
      console.log(`URL: ${spec.url}`);
      console.log(`Method: ${spec.method}`);
      console.log(`Description: ${spec.description || 'No description'}`);
      console.log(`Source: ${spec.sourceFile} (Line ${spec.lineNumber})`);
      if (spec.params && spec.params.length > 0) {
        console.log('Parameters:');
        spec.params.forEach((p: any) => {
          console.log(`  - ${p.name} (${p.type}, ${p.location}): ${p.description || ''}`);
        });
      }
      if (spec.payload) {
        console.log('Payload:');
        console.log(JSON.stringify(spec.payload, null, 2));
      }
    } else {
      console.error(`Command "${cmd}" not found.`);
    }
    return;
  }

  if (!spec) {
    console.error(`Command "${cmd}" not found. Use --list to see available commands.`);
    return;
  }

  try {
    const result = await executor(spec, args, config);
    console.log(JSON.stringify(result, null, 2));
  } catch (e: any) {
    console.error(`Error executing command:`, e.message);
  }
}

// 自动执行逻辑
if (process.argv[1].includes('cli.ts')) {
    const rawArgs = process.argv.slice(2);
    const { cmd, options } = parseArgs(rawArgs);

    const projectPath = process.env.PROJECT_PATH || process.cwd();
    const mapPath = path.join(projectPath, 'audit-results', 'command-map.json');
    const baseUrl = process.env.BASE_URL || '';

    if (fs.existsSync(mapPath)) {
        const commandMap = JSON.parse(fs.readFileSync(mapPath, 'utf8'));
        const config = { baseUrl };
        runCli(rawArgs, commandMap, config, executeApi);
    } else {
        if (!options.includes('--help') && cmd) {
            console.error('command-map.json not found at', mapPath);
            console.error('Please run the audit phase first.');
        } else {
            runCli(rawArgs, {}, { baseUrl }, executeApi);
        }
    }
}
