import axios from 'axios';

/**
 * 通用 API 执行器
 */
export async function executeApi(spec: any, args: Record<string, any>, config: { baseUrl: string; cookie?: string }) {
  let { url, method } = spec;
  const { baseUrl, cookie } = config;

  // 1. 替换路径参数
  const pathParams = url.match(/\{([a-zA-Z0-9_.]+)\}/g) || [];
  pathParams.forEach((p: string) => {
    const name = p.replace(/[{}]/g, '');
    if (args[name] !== undefined) {
      url = url.replace(p, args[name]);
      delete args[name]; // 从 args 中移除已使用的路径参数
    } else {
      throw new Error(`Missing required path parameter: ${name}`);
    }
  });

  // 2. 准备请求配置
  const requestConfig: any = {
    method,
    url: url.startsWith('http') ? url : `${baseUrl}${url}`,
    headers: {
      'Content-Type': 'application/json',
    },
    withCredentials: true,
  };

  if (cookie) {
    requestConfig.headers['Cookie'] = cookie;
  }

  // 3. 处理 Body 和 Query
  if (['POST', 'PUT', 'PATCH'].includes(method)) {
    // 如果有 payload 参数，直接使用；否则使用剩余的 args
    requestConfig.data = args.payload !== undefined ? args.payload : args;
  } else if (method === 'GET' || method === 'DELETE') {
    requestConfig.params = args.query !== undefined ? args.query : args;
  }

  // 4. 发送请求
  try {
    const response = await axios(requestConfig);
    return response.data;
  } catch (error: any) {
    if (error.response) {
      return {
        status: error.response.status,
        data: error.response.data,
      };
    }
    throw error;
  }
}
