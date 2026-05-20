import * as fs from 'fs';
import * as path from 'path';
import { CommandSpec, ParamMeta, ScanResult, ResolvedEntry, UnresolvedEntry } from './types';

/**
 * 语义合成器：将两层扫描结果转化为命令映射
 * - resolved 条目直接生成 CommandSpec
 * - unresolved 条目标记为待 AI 解析
 */
export function synthesizeCommandMap(scanResult: ScanResult, projectPath: string) {
  const resolvedCmds: CommandSpec[] = [];
  const unresolvedCmds: CommandSpec[] = [];

  // ---- 处理 resolved 条目 ----
  for (const entry of scanResult.resolved) {
    const cmd = resolvedToCommand(entry);
    resolvedCmds.push(cmd);
  }

  // ---- 处理 unresolved 条目 ----
  for (const entry of scanResult.unresolved) {
    const cmd = unresolvedToCommand(entry);
    unresolvedCmds.push(cmd);
  }

  // ---- 去重 resolved（同 URL + 同 method） ----
  const seen = new Set<string>();
  const deduped = resolvedCmds.filter(cmd => {
    const key = `${cmd.method}:${cmd.url}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });

  const apiMap = {
    globalConfig: {
      baseUrl: scanResult.symbolTable.baseUrl || undefined,
      authStrategy: undefined as string | undefined,
    },
    resolved: deduped,
    unresolved: unresolvedCmds,
  };

  // 保存到 audit-results
  const outputPath = path.join(projectPath, 'audit-results', 'command-map.json');
  if (!fs.existsSync(path.dirname(outputPath))) {
    fs.mkdirSync(path.dirname(outputPath), { recursive: true });
  }
  fs.writeFileSync(outputPath, JSON.stringify(apiMap, null, 2));

  return apiMap;
}

function resolvedToCommand(entry: ResolvedEntry): CommandSpec {
  const params: ParamMeta[] = [];

  // 路径参数 — 优先从 paramTypes 获取类型
  const pathVars = entry.url.match(/\{([a-zA-Z0-9_.]+)\}/g);
  if (pathVars) {
    pathVars.forEach((pv: string) => {
      const name = pv.replace(/[{}]/g, '');
      const type = entry.paramTypes?.[name] || 'string';
      params.push({ name, type, location: 'path', description: `路径参数 ${name}` });
    });
  }

  // Payload 提取
  let payload: Record<string, any> | undefined;

  // 优先使用从函数签名提取的 TS 类型
  if (entry.payloadType) {
    payload = {
      _type: entry.payloadType,
      _source: 'function-signature',
    };
    // 同时检查是否有内联 payload
    if (entry.payloadInline && Object.keys(entry.payloadInline).length > 0) {
      for (const [key, val] of Object.entries(entry.payloadInline)) {
        payload[key] = { type: 'any', required: true, description: `内联值: ${val}` };
      }
    }
  } else if (entry.payloadInline && Object.keys(entry.payloadInline).length > 0) {
    // JS 项目：只有内联对象字面量，无类型名
    payload = { _source: 'inline-object' };
    for (const [key, val] of Object.entries(entry.payloadInline)) {
      payload[key] = { type: 'any', required: true, description: `${val}` };
    }
  } else if (['POST', 'PUT', 'PATCH'].includes(entry.method) && entry.paramsRaw.length > 1) {
    // 回退：从原始参数中提取
    const rawArgs = entry.paramsRaw.filter(a => a && a !== entry.url && !a.includes('url') && !a.match(/^['"`]/));
    if (rawArgs.length > 0) {
      payload = {
        _raw: { type: 'any', required: true, description: `请求体参数: ${rawArgs.join(', ')}` },
      };
    }
  }

  const description = generateDescription(entry.url, entry.method);

  return {
    url: entry.url,
    method: entry.method,
    params,
    payload,
    description,
    sourceFile: entry.sourceFile,
    lineNumber: entry.line,
    snippet: entry.snippet,
    resolved: true,
    paramTypes: entry.paramTypes,
  };
}

function unresolvedToCommand(entry: UnresolvedEntry): CommandSpec {
  const params: ParamMeta[] = [];

  const expr = entry.expression;
  const urlMatch = expr.match(/['"`]([^'"`]*\/[^'"`]*)['"`]/);
  const tentativeUrl = urlMatch ? urlMatch[1] : `[${entry.reason}]`;

  // 从 tentative URL 提取路径参数
  const pathVars2 = tentativeUrl.match(/\{([a-zA-Z0-9_.]+)\}/g);
  if (pathVars2) {
    pathVars2.forEach((pv: string) => {
      const name = pv.replace(/[{}]/g, '');
      const type = entry.paramTypes?.[name] || 'string';
      params.push({ name, type, location: 'path', description: `路径参数 ${name}` });
    });
  }

  let descSuffix = '';
  if (entry.payloadType) {
    descSuffix = ` | payload类型: ${entry.payloadType}`;
  }

  // 构建 payload：优先类型注解，其次内联对象
  let payload: Record<string, any> | undefined;
  if (entry.payloadType) {
    payload = { _type: entry.payloadType, _source: 'function-signature' };
    if (entry.payloadInline && Object.keys(entry.payloadInline).length > 0) {
      for (const [key, val] of Object.entries(entry.payloadInline)) {
        payload[key] = { type: 'any', required: true, description: `${val}` };
      }
    }
  } else if (entry.payloadInline && Object.keys(entry.payloadInline).length > 0) {
    payload = { _source: 'inline-object' };
    for (const [key, val] of Object.entries(entry.payloadInline)) {
      payload[key] = { type: 'any', required: true, description: `${val}` };
    }
  }

  return {
    url: tentativeUrl,
    method: entry.method || 'UNKNOWN',
    params,
    description: `[待 AI 解析] ${entry.reason}: ${entry.expression.slice(0, 100)}${descSuffix}`,
    sourceFile: entry.sourceFile,
    lineNumber: entry.line,
    snippet: entry.snippet,
    payload,
    resolved: false,
    paramTypes: entry.paramTypes,
  };
}

function generateCmdName(url: string, method: string): string {
  const pathParts = url.split('/').filter((p: string) => p && !p.includes('{') && !p.includes('$') && !p.startsWith(':'));
  const prefix = pathParts[0] || 'api';
  let suffix = pathParts[pathParts.length - 1] || (method === 'GET' ? 'list' : 'create');

  if (suffix === prefix || pathParts.length === 1) {
    const verbMap: Record<string, string> = {
      GET: 'get',
      POST: 'post',
      PUT: 'put',
      PATCH: 'patch',
      DELETE: 'delete',
    };
    suffix = verbMap[method] || method.toLowerCase();
  }

  return `${prefix}.${suffix}`.toLowerCase().replace(/[^a-z0-9.]/g, '');
}

function generateDescription(url: string, method: string): string {
  const actionMap: Record<string, string> = {
    GET: '获取',
    POST: '提交',
    PUT: '更新',
    PATCH: '部分更新',
    DELETE: '删除',
  };
  const action = actionMap[method] || method;
  return `${action}: ${url}`;
}
