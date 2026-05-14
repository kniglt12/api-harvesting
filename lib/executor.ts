import axios from 'axios';
import { ApiSpec } from '../types';

/**
 * Executes an API call based on the provided spec and parameters.
 * 
 * @param spec The API specification (method, url, headers, etc.)
 * @param params Parameters for the API call. 
 *               - Path parameters should match placeholders in the URL (e.g., {id}).
 *               - Query parameters can be passed in a `params` field.
 *               - Request body should be passed in a `body` field.
 * @param config Optional configuration for baseUrl and additional headers (e.g., Cookie).
 * @returns The response data from the API.
 */
export async function executeApi(
  spec: ApiSpec, 
  params: any, 
  config?: { baseUrl?: string; cookie?: string; headers?: Record<string, string> }
) {
  const { method, url, headers: specHeaders } = spec;
  
  // 1. Handle path parameters: replace {key} in URL with params[key]
  let finalUrl = url;
  const body: Record<string, any> = { ...params?.body };
  
  if (params) {
    for (const key in params) {
      if (typeof params[key] !== 'object' || params[key] === null) {
        const placeholder = `{${key}}`;
        if (finalUrl.includes(placeholder)) {
          finalUrl = finalUrl.split(placeholder).join(String(params[key]));
        } else if (!params.body && !params.params) {
            // If not explicitly body/params, and not in URL, assume body for mutations
            if (['POST', 'PUT', 'PATCH'].includes(method.toUpperCase())) {
                body[key] = params[key];
            }
        }
      }
    }
  }
  
  const fullUrl = config?.baseUrl ? config.baseUrl + finalUrl : finalUrl;
  
  // 2. Execute the API call using axios
  const response = await axios({
    method: method as any,
    url: fullUrl,
    headers: {
      ...specHeaders,
      ...config?.headers,
      'Cookie': config?.cookie || '',
      'Accept': 'application/json'
    },
    params: params?.params, // axios uses 'params' for query string
    data: Object.keys(body).length > 0 ? body : undefined
  });
  
  return response.data;
}
