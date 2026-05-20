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
      const value = valueParts.join(':='); // 处理可能存在的冒号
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
 */
export async function runCli(
  argv: string[],
  commandMap: any,
  config: { baseUrl: string; cookie?: string },
  executor = executeApi
) {
  const { cmd, args, options } = parseArgs(argv);

  if (options.includes('--list')) {
    console.log('Available commands:');
    Object.keys(commandMap).forEach(name => console.log(`- ${name}`));
    return;
  }

  if (!cmd) {
    console.log('Usage: node lib/cli.ts <cmd> [key=value] [key:=json] [--options]');
    return;
  }

  if (options.includes('--help')) {
    const spec = commandMap[cmd];
    if (spec) {
      console.log(`Command: ${cmd}`);
      console.log(`URL: ${spec.url}`);
      console.log(`Method: ${spec.method}`);
      console.log(`Description: ${spec.description || 'No description'}`);
      if (spec.params && spec.params.length > 0) {
        console.log('Parameters:');
        spec.params.forEach((p: any) => {
          console.log(`  - ${p.name} (${p.type}, ${p.location}): ${p.description || ''}`);
        });
      }
    } else {
      console.error(`Command ${cmd} not found.`);
    }
    return;
  }

  try {
    const result = await executor(commandMap[cmd], args, config);
    console.log(JSON.stringify(result, null, 2));
  } catch (e: any) {
    console.error(`Error executing command ${cmd}:`, e.message);
  }
}

// 自动执行逻辑
if (process.argv[1].includes('cli.ts')) {
    const rawArgs = process.argv.slice(2);
    const { cmd, options } = parseArgs(rawArgs);
    
    // 从环境变量或参数中获取配置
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
