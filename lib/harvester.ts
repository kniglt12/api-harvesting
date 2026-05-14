import { parse } from '@babel/parser';
import traverse from '@babel/traverse';

export interface HarvestedContext {
  hasInterceptors: boolean;
  hasStorage: boolean;
  snippet: string;
}

export function harvestContext(code: string): HarvestedContext {
  const ast = parse(code, { 
    sourceType: 'module', 
    plugins: ['typescript', 'jsx'] 
  });

  let hasInterceptors = false;
  let hasStorage = false;

  traverse(ast, {
    MemberExpression(path) {
      // 识别 axios.interceptors.request.use 或 axios.interceptors.response.use
      const binding = path.toString();
      if (binding.startsWith('axios.interceptors')) {
        hasInterceptors = true;
      }

      // 识别 localStorage 或 sessionStorage
      if (path.get('object').isIdentifier({ name: 'localStorage' }) || 
          path.get('object').isIdentifier({ name: 'sessionStorage' })) {
        hasStorage = true;
      }
    },
    Identifier(path) {
      if (path.node.name === 'localStorage' || path.node.name === 'sessionStorage') {
        hasStorage = true;
      }
    }
  });

  return { hasInterceptors, hasStorage, snippet: code };
}
