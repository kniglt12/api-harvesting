import { performIntegratedScan } from './integrated_scanner';
import { ApiMap } from './types';

/**
 * 核心审计入口：使用集成扫描器单次遍历完成全量审计
 */
export async function performFullAudit(projectPath: string): Promise<ApiMap> {
  const { apiMap } = await performIntegratedScan(projectPath);
  return apiMap;
}
